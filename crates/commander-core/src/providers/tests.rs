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
        prompt: "hello".into(),
        full_access: false,
    }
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
fn plans_are_read_only_and_resumes_use_native_flags() {
    for (provider, profile, session) in [
        (Codex, "read-only", "resume"),
        (Claude, "plan", "--resume"),
        (Antigravity, "plan", "--conversation"),
    ] {
        let mut i = input(provider, Path::new("."));
        i.session_id = Some("abc".into());
        let (args, stdin) = invocation(&i);
        assert!(args.contains(&profile.to_owned()) && args.contains(&session.to_owned()));
        assert!(args.contains(&"abc".to_owned()));
        assert!(!args.contains(&i.prompt));
        assert!(stdin.contains(&i.prompt));
        i.full_access = true;
        assert!(run_provider(i, &AtomicBool::new(false), &mut |_| Ok(())).is_err());
    }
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
        else if(args[0]==="exec"){
            let text="";for await(const chunk of process.stdin)text+=chunk;
            emit({type:"thread.started",thread_id:"session-1"});
            emit({type:"item.updated",item:{type:"agent_message",id:"a",text:"hello ghp_"}});
            emit({type:"item.completed",item:{type:"agent_message",id:"a",text:"hello ghp_"+"A".repeat(32)}});
            if(text.trim()!=="missing")emit({type:"turn.completed"});
            if(text.trim()==="exit")process.exitCode=1;
            if(text.trim()==="conflict")emit({type:"turn.failed"});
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
        let r = run_provider(i, &AtomicBool::new(false), &mut |e| {
            if case == "callback" && matches!(e, ProviderEvent::TextDelta { .. }) {
                return Err("storage error".into());
            }
            events.push(e);
            Ok(())
        })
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
        for await(const chunk of process.stdin){}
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
        let prompt=""; for await(const chunk of process.stdin)prompt+=chunk;
        const emit=x=>console.log(JSON.stringify(x));
        if(prompt.includes("approval")){
            emit({event:"permission_denied",tool_name:"edit"});
            emit({event:"result",result:{status:"SUCCESS"}});
        }else{
            if(prompt.includes("rejected"))emit({type:"rate_limit_event",rate_limit_info:{status:"rejected"}});
            emit({type:"result",subtype:"error",error:{type:"rate_limit_error",message:"quota exceeded"}});
        }
    "#,
    );
    for prompt in ["approval", "plain", "rejected"] {
        let mut i = input(
            if prompt == "approval" {
                Antigravity
            } else {
                Claude
            },
            dir.path(),
        );
        i.prompt = prompt.to_owned();
        let r = run_provider(i, &AtomicBool::new(false), &mut |_| Ok(())).unwrap();
        assert_eq!(r.outcome, Failed);
        assert_eq!(r.quota_exhausted, (prompt == "rejected").then_some(true));
        assert_eq!(
            r.evidence,
            if prompt == "approval" {
                ApprovalRequired
            } else {
                ProviderResult
            }
        );
    }
}
