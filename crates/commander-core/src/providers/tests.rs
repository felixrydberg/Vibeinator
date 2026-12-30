use super::*;
use std::fs;

fn input(provider: ProviderId, dir: &Path) -> RunProviderInput {
    RunProviderInput {
        provider,
        executable: Some(
            dir.join(if cfg!(windows) {
                "fixture.cmd"
            } else {
                "fixture"
            })
            .to_string_lossy()
            .into_owned(),
        ),
        cwd: dir.to_string_lossy().into_owned(),
        model: None,
        reasoning_effort: None,
        session_id: None,
        permission_profile: ProviderPermissionProfile::WorkspaceWrite,
        workflow_read_only: true,
        interactive: true,
        prompt: "hello".into(),
        full_access: false,
    }
}

/// Answers every request on the second look, and records what was asked.
#[derive(Default)]
struct Answers {
    allow: bool,
    never: bool,
    looks: usize,
    asked: Vec<ApprovalRequest>,
    withdrawn: usize,
}
impl Approvals for Answers {
    fn request(&mut self, ask: ApprovalRequest) -> Result<(String, Option<bool>), String> {
        self.asked.push(ask);
        Ok((self.asked.len().to_string(), None))
    }
    fn answer(&mut self, _: &str) -> Result<Option<bool>, String> {
        self.looks += 1;
        Ok((!self.never && self.looks > 1).then_some(self.allow))
    }
    fn withdraw(&mut self, _: &str) -> Result<(), String> {
        self.withdrawn += 1;
        Ok(())
    }
}
fn run(input: RunProviderInput, answers: &mut Answers) -> (ProviderRunResult, Vec<ProviderEvent>) {
    let mut events = vec![];
    let result = run_provider(
        input,
        &AtomicBool::new(false),
        &mut |e| {
            events.push(e);
            Ok(())
        },
        answers,
    );
    (result.unwrap(), events)
}
fn text(events: &[ProviderEvent]) -> String {
    events
        .iter()
        .filter_map(|e| match e {
            ProviderEvent::TextDelta { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}
/// A line-based fixture: `on(frame)` handles each line Commander writes.
fn duplex(on: &str) -> tempfile::TempDir {
    fixture(&format!(
        r#"
        import {{createInterface}} from 'node:readline';
        import {{writeFileSync}} from 'node:fs';
        const args=process.argv.slice(2);
        const emit=x=>console.log(JSON.stringify(x));
        const saw=[];
        {on}
        for await(const line of createInterface({{input:process.stdin}})){{const m=JSON.parse(line);saw.push(m);on(m)}}
        writeFileSync("saw.json",JSON.stringify({{args,saw}}));
    "#
    ))
}
fn saw(dir: &tempfile::TempDir) -> Value {
    serde_json::from_str(&fs::read_to_string(dir.path().join("saw.json")).unwrap()).unwrap()
}

fn fixture(code: &str) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("fixture.mjs"), code).unwrap();
    #[cfg(windows)]
    fs::write(
        dir.path().join("fixture.cmd"),
        "@echo off\r\nnode \"%~dp0fixture.mjs\" %*\r\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.path().join("fixture");
        fs::write(
            &path,
            "#!/bin/sh\nexec node \"$(dirname \"$0\")/fixture.mjs\" \"$@\"\n",
        )
        .unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }
    dir
}

#[test]
fn plans_are_read_only_and_full_access_is_refused() {
    let mut i = input(Claude, Path::new("."));
    i.session_id = Some("abc".into());
    let args = invocation(&i).join(" ");
    assert!(args.contains("--permission-mode plan --permission-prompt-tool stdio --resume abc"));
    i.interactive = false;
    assert!(!invocation(&i)
        .join(" ")
        .contains("--permission-prompt-tool"));
    i.workflow_read_only = false;
    assert!(invocation(&i).contains(&"acceptEdits".into()));
    i.interactive = true;
    i.permission_profile = ProviderPermissionProfile::Auto;
    let args = invocation(&i).join(" ");
    assert!(args.contains("--permission-mode auto --permission-prompt-tool stdio"));
    i.workflow_read_only = true;
    assert!(invocation(&i).contains(&"plan".into()));
    for provider in [Codex, Claude, Antigravity] {
        let mut i = input(provider, Path::new("."));
        i.full_access = true;
        assert!(run_provider(
            i,
            &AtomicBool::new(false),
            &mut |_| Ok(()),
            &mut Answers::default()
        )
        .is_err());
    }
}

const CODEX: &str = r#"
    const thread="session-1",at={threadId:thread,turnId:"new"};
    const usage=(turnId,total,last)=>emit({method:"thread/tokenUsage/updated",params:{threadId:thread,turnId,tokenUsage:{total,last}}});
    const n=(i,c,o)=>({inputTokens:i,cachedInputTokens:c,outputTokens:o,totalTokens:i+o});
    const end=(status="completed",error=null)=>emit({method:"turn/completed",params:{threadId:thread,turn:{id:"new",status,error}}});
    const item=(when,item,threadId=thread)=>emit({method:"item/"+when,params:{threadId,turnId:"new",item}});
    function on(m){
        if(m.method==="initialize")emit({id:m.id,result:{userAgent:"fixture"}});
        if(m.method==="thread/start"||m.method==="thread/resume"){
            emit({id:m.id,result:{thread:{id:thread}}});
            usage("old",n(100,50,10),n(100,50,10));
        }
        if(m.method==="turn/start"){
            emit({id:m.id,result:{turn:{id:"new"}}});
            emit({method:"turn/started",params:{threadId:thread,turn:{id:"new"}}});
            start(m.params.input[0].text);
        }
        if(!m.method&&m.result)answered(m);
    }
"#;

#[test]
fn codex_streams_text_children_and_only_this_turns_usage() {
    let dir = duplex(&format!(
        r#"{CODEX}
        function start(){{
            emit({{method:"item/agentMessage/delta",params:{{...at,itemId:"a",delta:"Hello "}}}});
            item("completed",{{type:"agentMessage",id:"a",text:"Hello world"}});
            item("completed",{{type:"subAgentActivity",id:"s",kind:"started",agentThreadId:"child",agentPath:"/root/review"}});
            item("completed",{{type:"agentMessage",id:"c",text:"Looks good"}},"child");
            emit({{method:"turn/completed",params:{{threadId:"child",turn:{{id:"x",status:"failed"}}}}}});
            item("completed",{{type:"subAgentActivity",id:"s2",kind:"completed",agentThreadId:"child",agentPath:"/root/review"}});
            usage("new",n(160,80,14),n(60,30,4));
            usage("new",n(260,170,20),n(100,90,6));
            end();
        }}"#
    ));
    let mut i = input(Codex, dir.path());
    i.session_id = Some("session-1".into());
    i.model = Some("test".into());
    i.reasoning_effort = Some(ProviderReasoningEffort::Low);
    let (r, events) = run(i, &mut Answers::default());
    assert_eq!(r.outcome, Completed, "{r:?}");
    assert_eq!(text(&events), "Hello world");
    let events = json!(events);
    let of = |kind: &str| -> Vec<Value> {
        let all = events.as_array().unwrap().iter();
        all.filter(|e| e["type"] == kind).cloned().collect()
    };
    assert_eq!(
        of("result")[0]["usage"],
        json!({"inputTokens":160,"cachedInputTokens":120,"outputTokens":10,"totalTokens":170})
    );
    let agents: Vec<_> = of("subagent").iter().map(|e| e["agent"].clone()).collect();
    assert_eq!(
        agents,
        [
            json!({"id":"child","state":"started","name":"review"}),
            json!({"id":"child","state":"message","role":"assistant","text":"Looks good"}),
            json!({"id":"child","state":"completed","name":"review"}),
        ]
    );
    let saw = saw(&dir);
    assert_eq!(saw["args"], json!(["app-server", "--listen", "stdio://"]));
    let (thread, turn) = (&saw["saw"][2], &saw["saw"][3]["params"]);
    assert_eq!(thread["method"], "thread/resume");
    assert_eq!(thread["params"]["sandbox"], "read-only");
    assert_eq!(thread["params"]["model"], "test");
    assert_eq!(turn["effort"], "low");
}

#[test]
fn codex_requests_get_single_use_answers_and_child_requests_never_hang() {
    let dir = duplex(&format!(
        r#"{CODEX}
        let open=5;
        const ask=(id,method,params,threadId=thread)=>emit({{id,method:"item/"+method+"/requestApproval",params:{{threadId,...params}}}});
        function start(){{
            item("started",{{type:"fileChange",id:"f",changes:[{{path:"/a.txt",kind:{{type:"update",move_path:"/b.txt"}}}}]}});
            ask(0,"commandExecution",{{kind:"command",command:"npm test",cwd:"/elsewhere",reason:"May I?"}},"child");
            ask(1,"fileChange",{{itemId:"f"}});
            ask(2,"permissions",{{permissions:{{network:{{enabled:true}}}}}});
            ask(3,"commandExecution",{{kind:"command",command:"npm test",availableDecisions:["cancel"]}});
            emit({{id:4,method:"item/tool/requestUserInput",params:{{threadId:thread}}}});
        }}
        function answered(){{if(!--open)end()}}
        "#
    ).replace("if(!m.method&&m.result)", "if(!m.method&&(m.result||m.error))"));
    for allow in [true, false] {
        let mut answers = Answers {
            allow,
            ..Default::default()
        };
        let mut i = input(Codex, dir.path());
        i.workflow_read_only = false;
        if allow {
            i.permission_profile = ProviderPermissionProfile::Auto
        }
        let (r, _) = run(i, &mut answers);
        assert_eq!(r.outcome, Completed, "{r:?}");
        let asked: Vec<_> = answers.asked.iter().map(|a| a.target.as_str()).collect();
        assert_eq!(
            asked,
            [
                "npm test\n(in /elsewhere)",
                "/a.txt\n/b.txt",
                r#"Extra permissions {"network":{"enabled":true}}"#
            ]
        );
        assert!(answers.asked.iter().all(|a| a.outside_sandbox));
        let saw = saw(&dir);
        let thread = &saw["saw"][2]["params"];
        let reviewer = if allow { "auto_review" } else { "user" };
        assert_eq!(thread["approvalsReviewer"], reviewer);
        assert_eq!(thread["sandbox"], "workspace-write");
        let reply = |id: u64| {
            let all = saw["saw"].as_array().unwrap().iter();
            let mut found = all.filter(|m| m["id"] == id && m["method"].is_null());
            found.next().unwrap().clone()
        };
        let decision = if allow { "accept" } else { "decline" };
        for id in [0, 1] {
            assert_eq!(reply(id)["result"], json!({"decision":decision}));
        }
        let granted = if allow {
            json!({"network":{"enabled":true}})
        } else {
            json!({})
        };
        assert_eq!(
            reply(2)["result"],
            json!({"permissions":granted,"scope":"turn"})
        );
        assert_eq!(reply(3)["result"]["decision"], "decline");
        assert_eq!(reply(4)["error"]["code"], -32601);
    }
}

#[test]
fn a_waiting_request_can_be_withdrawn_or_cancelled() {
    let dir = duplex(&format!(
        r#"{CODEX}
        function start(text){{
            emit({{id:7,method:"item/commandExecution/requestApproval",params:{{threadId:thread,command:"x"}}}});
            if(text==="resolved"){{emit({{method:"serverRequest/resolved",params:{{threadId:thread,requestId:7}}}});end()}}
        }}
        function answered(){{}}"#
    ));
    let waits = || Answers {
        never: true,
        ..Default::default()
    };
    let mut i = input(Codex, dir.path());
    i.prompt = "resolved".into();
    let mut answers = waits();
    assert_eq!(run(i, &mut answers).0.outcome, Completed);
    assert_eq!(answers.withdrawn, 1);

    let cancel = AtomicBool::new(false);
    let r = std::thread::scope(|s| {
        s.spawn(|| {
            std::thread::sleep(Duration::from_millis(1500));
            cancel.store(true, Ordering::Release)
        });
        let i = input(Codex, dir.path());
        run_provider(i, &cancel, &mut |_| Ok(()), &mut waits()).unwrap()
    });
    assert_eq!(r.outcome, Cancelled, "{r:?}");
}

#[test]
fn steady_output_does_not_postpone_an_answer() {
    let dir = duplex(&format!(
        r#"{CODEX}
        let noise;
        function start(){{
            emit({{id:7,method:"item/commandExecution/requestApproval",params:{{threadId:thread,command:"x"}}}});
            noise=setInterval(()=>emit({{method:"noise"}}),5);
            setTimeout(()=>process.exit(3),4000).unref();
        }}
        function answered(){{clearInterval(noise);end()}}"#
    ));
    let (r, _) = run(input(Codex, dir.path()), &mut Answers::default());
    assert_eq!(r.outcome, Completed, "{r:?}");
}

#[test]
fn tool_arguments_are_cleaned_before_they_are_shown() {
    let dir = tempfile::tempdir().unwrap();
    let mut deep = json!({});
    for _ in 0..80 {
        deep = json!([deep])
    }
    let frame = |provider, args: &Value| match provider {
        Claude => {
            json!({"request":{"subtype":"can_use_tool","tool_name":"mcp__a__b","input":args}})
        }
        _ => json!({"method":"session/request_permission","params":{
            "toolCall":{"name":"mcp__a__b","kind":"other","rawInput":{"nested":args}},
            "options":[{"optionId":"b","kind":"allow_once"}]}}),
    };
    for provider in [Claude, Antigravity] {
        let parse = |args: &Value| {
            let input = input(provider, dir.path());
            requests::parse(&input, &frame(provider, args), &HashMap::new()).unwrap()
        };
        let requests::Incoming::Ask(asked) = parse(&json!({"q":1,"password":"hunter2"})) else {
            panic!("{provider} was refused")
        };
        assert!(asked.target.contains(r#""q":1"#), "{}", asked.target);
        assert!(!asked.target.contains("hunter2"), "{}", asked.target);
        assert!(matches!(parse(&deep), requests::Incoming::Refuse));
    }
}

#[test]
fn antigravity_answers_by_option_kind_and_reports_a_silent_decline() {
    let dir = duplex(
        r#"
        const reply=(m,result)=>emit({jsonrpc:"2.0",id:m.id,result});
        const update=update=>emit({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s1",update}});
        let prompt;
        function on(m){
            if(m.method==="initialize")reply(m,{protocolVersion:1});
            if(m.method==="session/new"){update({sessionUpdate:"agent_message_chunk",content:{text:"old"}});reply(m,{sessionId:"s1"})}
            if(m.method==="session/set_mode"||m.method==="session/set_model")reply(m,{});
            if(m.method==="session/prompt"){
                prompt=m;
                const toolCall={toolCallId:"t",name:"run_command",kind:"execute",status:"pending",rawInput:{CommandLine:"npm test"}};
                update({...toolCall,sessionUpdate:"tool_call"});
                emit({jsonrpc:"2.0",id:"9",method:"session/request_permission",params:{sessionId:"s1",toolCall,
                    options:[{optionId:"a",kind:"allow_always"},{optionId:"b",kind:"allow_once"},{optionId:"c",kind:"reject_once"}]}});
            }
            if(m.id==="9"){
                const allowed=m.result.outcome.optionId==="b";
                update({sessionUpdate:"tool_call_update",toolCallId:"t",title:"npm test"});
                update({sessionUpdate:"tool_call_update",toolCallId:"t",status:allowed?"completed":"failed"});
                update({sessionUpdate:"tool_call_update",toolCallId:"t",content:[]});
                if(allowed)update({sessionUpdate:"agent_message_chunk",content:{type:"text",text:"Passed"}});
                reply(prompt,{stopReason:"end_turn",usage:{inputTokens:10,outputTokens:3,cachedReadTokens:20,cachedWriteTokens:0,thoughtTokens:2,totalTokens:33}});
            }
        }"#,
    );
    for allow in [true, false] {
        let mut answers = Answers {
            allow,
            ..Default::default()
        };
        let mut i = input(Antigravity, dir.path());
        i.model = Some("fixture-low".into());
        i.workflow_read_only = false;
        // In Auto, a request that Antigravity passes on still waits for the user.
        if allow {
            i.permission_profile = ProviderPermissionProfile::Auto
        }
        let (r, events) = run(i, &mut answers);
        assert_eq!(r.outcome, Completed, "{r:?}");
        assert_eq!(answers.asked[0].target, "npm test");
        assert_eq!(text(&events), if allow { "Passed" } else { "" });
        let tools: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                ProviderEvent::Tool { kind, state, .. } => Some((*kind, *state)),
                _ => None,
            })
            .collect();
        let ended = if allow {
            ActivityState::Completed
        } else {
            ActivityState::Failed
        };
        let command = ActivityKind::Command;
        assert_eq!(tools, [(command, ActivityState::Started), (command, ended)]);
        let saw = saw(&dir);
        let methods: Vec<_> = saw["saw"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["method"].as_str())
            .collect();
        assert_eq!(
            methods,
            [
                "initialize",
                "session/new",
                "session/set_mode",
                "session/set_model",
                "session/prompt"
            ]
        );
        let mode = if allow { "auto" } else { "accept-edits" };
        assert_eq!(saw["saw"][2]["params"]["modeId"], mode);
        let usage = json!(events
            .iter()
            .find(|e| matches!(e, ProviderEvent::Result { .. })));
        assert_eq!(
            usage["usage"],
            json!({"inputTokens":30,"cachedInputTokens":20,"outputTokens":3,"thinkingTokens":2,"totalTokens":33})
        );
    }
}

#[test]
fn a_provider_that_stops_before_the_prompt_was_never_given_it() {
    for (provider, code) in [
        (Codex, "process.exit(2)"),
        (
            Antigravity,
            "for await(const _ of process.stdin){console.log(JSON.stringify({id:1,error:{code:-1}}));break}",
        ),
    ] {
        let dir = fixture(code);
        let (r, _) = run(input(provider, dir.path()), &mut Answers::default());
        assert_eq!((r.outcome, r.evidence), (Failed, SpawnError), "{r:?}");
    }
}

#[test]
fn claude_requests_use_the_exact_input_and_never_leave_plan_mode() {
    let dir = duplex(
        r#"
        const ask=(request_id,tool_name,input)=>emit({type:"control_request",request_id,request:{subtype:"can_use_tool",tool_name,input,description:"Why"}});
        const cases={b:["Bash",{command:"npm test",timeout:5}],r:["Read",{file_path:"/x"}],w:["Write",{file_path:"/y",content:"z"}],m:["mcp__a__b",{q:1}],p:["ExitPlanMode",{plan:"x"}]};
        let open=Object.keys(cases).length;
        function on(m){
            if(m.type==="user"){
                emit({type:"system",subtype:"init",session_id:"abc"});
                for(const [id,[name,input]] of Object.entries(cases))ask(id,name,input);
            }
            if(m.type==="control_response"&&!--open)emit({type:"result",subtype:"success"});
        }"#,
    );
    let mut answers = Answers {
        allow: true,
        ..Default::default()
    };
    let (r, _) = run(input(Claude, dir.path()), &mut answers);
    assert_eq!(r.outcome, Completed, "{r:?}");
    let asked: Vec<_> = answers
        .asked
        .iter()
        .map(|a| (json!(a.kind).as_str().unwrap().to_owned(), a.target.clone()))
        .collect();
    let expected = [
        ("command", "npm test"),
        ("file-read", "/x"),
        ("file-change", "/y"),
        ("other", r#"mcp__a__b {"q":1}"#),
    ];
    assert_eq!(asked, expected.map(|(a, b)| (a.to_owned(), b.to_owned())));
    let saw = saw(&dir);
    let reply = |id: &str| {
        let all = saw["saw"].as_array().unwrap().iter();
        let mut found = all.filter(|m| m["response"]["request_id"] == id);
        found.next().unwrap()["response"]["response"].clone()
    };
    assert_eq!(
        reply("b"),
        json!({"behavior":"allow","updatedInput":{"command":"npm test","timeout":5}})
    );
    assert_eq!(reply("p")["behavior"], "deny");
}

#[test]
fn fake_codex_exchange_uses_two_requests_and_ignores_opaque_fields() {
    let dir = fixture(
        r#"
        import {createInterface} from 'node:readline';
        const emit=value=>console.log(JSON.stringify(value));
        for await(const line of createInterface({input:process.stdin})){
            let {method,id}=JSON.parse(line);
            if(method==="initialize")emit({id,result:{userAgent:"fixture"}});
            if(method==="account/rateLimits/read")emit({id,result:{
                accountId:"do-not-save",rateLimits:{primary:{usedPercent:35},credits:{balance:"12.5"}},
                rateLimitsByLimitId:{codex:{primary:{usedPercent:1,windowDurationMins:300,resetsAt:1900000000},secondary:{usedPercent:75,windowDurationMins:10080}}}
            }});
        }
    "#,
    );
    let usage = get_provider_usage(Codex, input(Codex, dir.path()).executable.as_deref());
    assert!(usage.supported, "{usage:?}");
    assert_eq!(usage.windows.len(), 3);
    assert_eq!(usage.windows[0].label, "5h");
    assert_eq!(usage.windows[0].used_percent, Some(1.));
    assert_eq!(usage.windows[1].label, "Weekly");
    assert_eq!(usage.windows[2].remaining, Some(12.5));
    assert!(!json!(usage).to_string().contains("do-not-save"));
}

#[test]
fn fake_providers_report_usage_only_after_supported_versions() {
    let dir = fixture(
        r#"
        const args=process.argv.slice(2);
        if(args[0]==="--version")console.log("fixture 2.1.285");
        else if(args.includes("/usage")){
            console.log(JSON.stringify({type:"assistant",usage_report:{rate_limits:{limits:[{kind:"session",percent:18}]}}}));
            console.log(JSON.stringify({type:"result",subtype:"success"}));
        }else if(args[0]==="usage")console.log(JSON.stringify({command:{name:"usage",data:{groups:[{name:"Gemini",buckets:[{window:"5h",remaining_fraction:0.01},{window:"weekly",remaining_amount:0}]}]}}}));
    "#,
    );
    let cli = input(Claude, dir.path()).executable;
    let claude = get_provider_usage(Claude, cli.as_deref());
    assert!(claude.supported, "{claude:?}");
    assert_eq!(claude.windows[0].used_percent, Some(18.));
    let agy = get_provider_usage(Antigravity, cli.as_deref());
    assert!(agy.supported, "{agy:?}");
    assert_eq!(agy.windows[0].label, "Gemini · 5h");
    assert_eq!(agy.windows[0].used_percent, Some(99.));
    assert_eq!(agy.windows[1].remaining, Some(0.));
    let old = fixture("console.log(process.argv.includes('--version')?'1.3.2':'{}')");
    for p in [Claude, Antigravity] {
        let report = get_provider_usage(p, input(p, old.path()).executable.as_deref());
        assert!(!report.supported);
        assert!(report.message.unwrap().contains("version"));
    }
}

#[test]
fn codex_requires_matching_session_terminal_and_clean_exit() {
    let dir = fixture(
        r#"
        const args=process.argv.slice(2);
        const emit=x=>console.log(JSON.stringify(x));
        if(args[0]==="--version")console.log("fixture 0.1.2");
        else if(args[0]==="debug")emit({models:[{slug:"test",visibility:"list"},{slug:"hidden",visibility:"hidden"}]});
        else if(args[0]==="app-server"){
            const {createInterface}=await import("node:readline");
            const threadId="session-1";
            for await(const line of createInterface({input:process.stdin})){
                const {id,method,params}=JSON.parse(line);
                if(method==="initialize")emit({id,result:{}});
                if(method==="thread/resume")emit({id,result:{thread:{id:threadId}}});
                if(method!=="turn/start")continue;
                const text=params.input[0].text;
                emit({id,result:{turn:{id:"t"}}});
                emit({method:"item/agentMessage/delta",params:{threadId,itemId:"a",delta:"hello ghp_"}});
                emit({method:"item/completed",params:{threadId,item:{type:"agentMessage",id:"a",text:"hello ghp_"+"A".repeat(32)}}});
                const end=status=>emit({method:"turn/completed",params:{threadId,turn:{status}}});
                if(text==="missing")process.exit();
                end("completed");
                if(text==="exit")process.exitCode=1;
                if(text==="conflict")end("failed");
            }
        }
    "#,
    );
    let probe = probe_provider(Codex, input(Codex, dir.path()).executable.as_deref());
    assert_eq!(
        probe.authentication,
        ProviderAuthenticationStatus::Authenticated
    );
    assert_eq!(probe.models, ["test"]);
    for (case, outcome) in [
        ("success", Completed),
        ("missing", Uncertain),
        ("wrong-session", Uncertain),
        ("exit", Uncertain),
        ("conflict", Uncertain),
        ("callback", Uncertain),
    ] {
        let mut i = input(Codex, dir.path());
        i.prompt = case.into();
        i.session_id = Some(
            if case == "wrong-session" {
                "different"
            } else {
                "session-1"
            }
            .into(),
        );
        let mut events = vec![];
        let r = run_provider(
            i,
            &AtomicBool::new(false),
            &mut |e| {
                if case == "callback" && matches!(e, ProviderEvent::TextDelta { .. }) {
                    return Err("storage error".into());
                }
                events.push(e);
                Ok(())
            },
            &mut Answers::default(),
        )
        .unwrap();
        assert_eq!(r.outcome, outcome, "{case} {r:?}");
        assert_eq!(
            events
                .iter()
                .any(|e| matches!(e, ProviderEvent::Result { .. })),
            case == "success"
        );
        if case == "success" {
            let text: String = events
                .into_iter()
                .filter_map(|e| match e {
                    ProviderEvent::TextDelta { text, .. } => Some(text),
                    _ => None,
                })
                .collect();
            assert_eq!(text, "hello [redacted]");
        }
    }
}

#[test]
fn claude_separates_child_output_and_counts_cache_tokens() {
    let dir = fixture(
        r#"
        for await(const chunk of process.stdin)break;
        const emit=x=>console.log(JSON.stringify(x));
        emit({type:"system",subtype:"init",session_id:"abc"});
        emit({type:"assistant",message:{id:"a",content:[{type:"tool_use",id:"child",name:"Agent"}]}});
        emit({type:"assistant",parent_tool_use_id:"child",message:{content:"quoted"}});
        emit({type:"result",parent_tool_use_id:"child",subtype:"error"});
        emit({type:"stream_event",event:{type:"message_start",message:{id:"b"}}});
        emit({type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text:"parent"}}});
        emit({type:"assistant",message:{id:"b",content:[{type:"text",text:"parent"}]}});
        emit({type:"result",subtype:"success",usage:{input_tokens:4,cache_read_input_tokens:20,cache_creation_input_tokens:5,output_tokens:8}});
    "#,
    );
    let mut events = vec![];
    let r = run_provider(
        input(Claude, dir.path()),
        &AtomicBool::new(false),
        &mut |e| {
            events.push(e);
            Ok(())
        },
        &mut Answers::default(),
    )
    .unwrap();
    assert_eq!(r.outcome, Completed, "{r:?}");
    assert!(events.iter().any(|e| matches!(e,ProviderEvent::Subagent{agent:ProviderSubagent::Message{text,..}} if text=="quoted")));
    assert!(events.iter().any(|e| matches!(
        e,
        ProviderEvent::Result {
            usage: Some(ProviderUsageTotals {
                input_tokens: Some(29),
                cached_input_tokens: Some(20),
                ..
            }),
            ..
        }
    )));
    let out: String = events
        .into_iter()
        .filter_map(|e| match e {
            ProviderEvent::TextDelta { text, .. } => Some(text),
            _ => None,
        })
        .collect();
    assert_eq!(out, "parent");
}

#[test]
fn quota_needs_machine_evidence_and_an_error() {
    let dir = fixture(
        r#"
        let prompt=""; for await(const chunk of process.stdin){prompt+=chunk;break}
        const emit=x=>console.log(JSON.stringify(x));
        if(prompt.includes("rejected"))emit({type:"rate_limit_event",rate_limit_info:{status:"rejected"}});
        emit({type:"result",subtype:"error",error:{type:"rate_limit_error",message:"quota exceeded"}});
    "#,
    );
    for prompt in ["plain", "rejected"] {
        let mut i = input(Claude, dir.path());
        i.prompt = prompt.to_owned();
        let (r, _) = run(i, &mut Answers::default());
        assert_eq!((r.outcome, r.evidence), (Failed, ProviderResult));
        assert_eq!(r.quota_exhausted, (prompt == "rejected").then_some(true));
    }
    let dir = duplex(&format!(
        "{CODEX} function start(t){{end('failed',{{message:'limit',codexErrorInfo:t}})}}"
    ));
    for (info, quota) in [("usageLimitExceeded", Some(true)), ("other", None)] {
        let mut i = input(Codex, dir.path());
        i.prompt = info.into();
        let (r, _) = run(i, &mut Answers::default());
        assert_eq!((r.outcome, r.quota_exhausted), (Failed, quota));
    }
}

/// Each provider says what it uses in its own words. All of them end up as the same event, and one
/// that says nothing, or something unusable, reports nothing.
#[test]
fn every_provider_reports_the_route_it_used_and_never_guesses() {
    let claude = |settings: &str, models: [&str; 3]| {
        format!(
            r#"
            const say=(model,parent)=>emit({{type:"assistant",parent_tool_use_id:parent,message:{{id:model,model,content:[{{type:"text",text:"x"}}]}}}});
            function on(m){{
                if(m.type==="control_request")emit({{type:"control_response",response:{settings}}});
                if(m.type!=="user")return;
                emit({{type:"system",subtype:"init",session_id:"s1"}});
                say("{}",null);say("{}","tool");say("{}",null);
                emit({{type:"result",subtype:"success"}});
            }}"#,
            models[0], models[1], models[2]
        )
    };
    let codex = |thread: &str, turn: &str| {
        format!(
            r#"{CODEX}
            function start(){{{turn}end()}}"#
        )
        .replace("result:{thread:{id:thread}}", thread)
    };
    let agy = |session: &str, turn: &str| {
        format!(
            r#"
            const reply=(m,result)=>emit({{jsonrpc:"2.0",id:m.id,result}});
            const update=update=>emit({{jsonrpc:"2.0",method:"session/update",params:{{sessionId:"s1",update}}}});
            function on(m){{
                if(m.method==="initialize")reply(m,{{protocolVersion:1}});
                if(m.method==="session/new")reply(m,{session});
                if(m.method==="session/set_mode"||m.method==="session/set_model")reply(m,{{}});
                if(m.method==="session/prompt"){{{turn}reply(m,{{stopReason:"end_turn"}})}}
            }}"#
        )
    };
    let reported = [
        (
            Codex,
            codex(
                r#"result:{thread:{id:thread},model:"gpt-a",reasoningEffort:"medium"}"#,
                r#"emit({method:"model/rerouted",params:{threadId:"child",toModel:"gpt-child"}});
                   emit({method:"model/rerouted",params:{threadId:thread,toModel:"gpt-b"}});
                   const settings=threadSettings=>emit({method:"thread/settings/updated",params:{threadId:thread,threadSettings}});
                   settings({model:"gpt-c",effort:null});
                   settings({model:"gpt-c",effort:"low"});
                   settings({model:"gpt-d",effort:"unheard-of"});"#,
            ),
            vec![
                ("gpt-a", "medium"),
                ("gpt-b", "medium"),
                ("gpt-c", ""),
                ("gpt-c", "low"),
                ("gpt-d", ""),
            ],
        ),
        (
            Claude,
            claude(
                r#"{subtype:"success",request_id:"commander-settings",response:{applied:{model:"claude-a-1",effort:"medium"}}}"#,
                ["claude-a-1", "claude-child-1", "claude-b-1"],
            ),
            vec![("claude-a-1", "medium"), ("claude-b-1", "medium")],
        ),
        (
            Antigravity,
            agy(
                r#"{sessionId:"s1",models:{currentModelId:"fixture-high"}}"#,
                r#"update({sessionUpdate:"config_option_update",configOptions:[{id:"model",currentValue:"other"},{id:"thought_level",currentValue:"low"}]});
                   update({sessionUpdate:"config_option_update",configOptions:[{id:"model",currentValue:"other-medium"},{id:"thought_level",currentValue:"low"}]});
                   update({sessionUpdate:"config_option_update",configOptions:[{id:"model",currentValue:"plain"}]});
                   update({sessionUpdate:"config_option_update",configOptions:[{id:"model",currentValue:"plain"},{id:"thought_level",currentValue:null}]});"#,
            ),
            vec![
                ("fixture-high", "high"),
                ("other", "low"),
                ("other-medium", "medium"),
                ("plain", "medium"),
                ("plain", ""),
            ],
        ),
    ];
    let silent = [
        (Codex, codex("result:{thread:{id:thread}}", ""), vec![]),
        (
            Claude,
            claude(
                r#"{subtype:"error",request_id:"commander-settings",error:"Unsupported"}"#,
                ["<synthetic>", "claude-child-1", "<synthetic>"],
            ),
            vec![],
        ),
        (Antigravity, agy(r#"{sessionId:"s1"}"#, ""), vec![]),
    ];
    // What was asked for is not proof of what runs.
    let asked = [
        (
            Codex,
            codex(
                r#"result:{thread:{id:thread},model:"gpt-a",reasoningEffort:"medium"}"#,
                "",
            ),
            vec![("gpt-a", "")],
        ),
        (
            Antigravity,
            agy(
                r#"{sessionId:"s1",models:{currentModelId:"other-low"}}"#,
                "",
            ),
            vec![],
        ),
    ];
    let auto = reported.into_iter().chain(silent).map(|case| (case, false));
    for ((provider, script, expected), explicit) in
        auto.chain(asked.into_iter().map(|case| (case, true)))
    {
        let dir = duplex(&script);
        let mut request = input(provider, dir.path());
        if explicit && provider == Codex {
            request.reasoning_effort = Some(ProviderReasoningEffort::High);
        }
        if explicit && provider == Antigravity {
            request.model = Some("fixture-high".into());
        }
        let (r, events) = run(request, &mut Answers::default());
        assert_eq!(r.outcome, Completed, "{provider}: {r:?}");
        let routes: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                ProviderEvent::Route {
                    model,
                    reasoning_effort,
                } => Some((
                    model.clone().unwrap_or_default(),
                    reasoning_effort.map(|e| e.to_string()).unwrap_or_default(),
                )),
                _ => None,
            })
            .collect();
        let expected: Vec<_> = expected
            .iter()
            .map(|(m, e)| (m.to_string(), e.to_string()))
            .collect();
        assert_eq!(routes, expected, "{provider}");
    }
}

#[test]
fn a_hidden_antigravity_turn_cut_off_by_a_refusal_fails_and_is_told_to_skip_the_shell() {
    let dir = duplex(
        r#"
        const reply=(m,result)=>emit({jsonrpc:"2.0",id:m.id,result});
        const say=text=>emit({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s1",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
        let prompt;
        function on(m){
            if(m.method==="initialize")reply(m,{protocolVersion:1});
            if(m.method==="session/new")reply(m,{sessionId:"s1"});
            if(m.method==="session/set_mode")reply(m,{});
            if(m.method==="session/prompt"){
                prompt=m;
                say("I'll inspect the repository.");
                emit({jsonrpc:"2.0",id:"9",method:"session/request_permission",params:{sessionId:"s1",
                    toolCall:{toolCallId:"t",kind:"execute",rawInput:{CommandLine:"dir"}},
                    options:[{optionId:"b",kind:"allow_once"},{optionId:"c",kind:"reject_once"}]}});
            }
            if(m.id==="9"){
                if(prompt.params.prompt[0].text.includes("carry on"))say("The plan.");
                reply(prompt,{stopReason:"end_turn"});
            }
        }"#,
    );
    for (ask, expected) in [("plan", Failed), ("carry on", Completed)] {
        let mut i = input(Antigravity, dir.path());
        i.interactive = false;
        i.prompt = ask.into();
        let (r, _) = run(i, &mut Answers::default());
        assert_eq!(r.outcome, expected, "{ask}: {r:?}");
        let sent = saw(&dir);
        let prompt = sent["saw"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["method"] == "session/prompt")
            .unwrap()["params"]["prompt"][0]["text"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(prompt.starts_with(ask), "{prompt}");
        assert!(prompt.contains("shell"), "{prompt}");
    }
}

#[test]
fn antigravity_quota_notice_sent_as_a_reply_fails_the_turn() {
    let dir = duplex(
        r#"
        const reply=(m,result)=>emit({jsonrpc:"2.0",id:m.id,result});
        function on(m){
            if(m.method==="initialize")reply(m,{protocolVersion:1});
            if(m.method==="session/new")reply(m,{sessionId:"s1"});
            if(m.method==="session/set_mode")reply(m,{});
            if(m.method==="session/prompt"){
                for(const text of JSON.parse(m.params.prompt[0].text))
                    emit({jsonrpc:"2.0",method:"session/update",params:{sessionId:"s1",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
                reply(m,{stopReason:"end_turn"});
            }
        }"#,
    );
    let notice = "\n\u{26a0} Individual quota reached. Resets in 1h.\n";
    let spent = (Failed, Some(true));
    for (chunks, expected) in [
        (vec![notice], spent),
        (vec!["Checking the files.", notice], spent),
        (vec!["\n\u{26a0} Individual ", "quota reached.\n"], spent),
        // A plan that quotes the notice carries on after it.
        (
            vec![
                "The adapter matches:\n",
                notice,
                "## Verification\nTest it.",
            ],
            (Completed, None),
        ),
    ] {
        let mut i = input(Antigravity, dir.path());
        i.prompt = serde_json::to_string(&chunks).unwrap();
        let (r, events) = run(i, &mut Answers::default());
        assert_eq!((r.outcome, r.quota_exhausted), expected, "{chunks:?}");
        assert_eq!(text(&events), chunks.concat());
    }
}
