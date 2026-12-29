export const title = "Commander durable turn ownership, recovery, and reconciliation";

const actingClient = (from, to) => {
  for (const c of Object.keys(from.pc)) {
    if (from.pc[c] !== to.pc[c] || from.procState[c] !== to.procState[c]) return c;
  }
  return to.ownerPid !== "none" ? to.ownerPid : from.ownerPid;
};

const describeTurn = (v, idx) => {
  if (idx > v.turnCount) return null;
  const del = v.turnDelivery[idx];
  const out = v.turnOutcome[idx];
  const rec = v.reconciled[idx];
  const kind = v.turnKind[idx];
  const prefix = kind === "continue" ? `T${idx} (resume/handoff)` : `T${idx} (start)`;
  const outcomeLabel = out === "none" ? "open" : out;
  const recLabel = rec === "none" ? "" : `, reconciled:${rec}`;
  const ask = v.approval[idx] === "none" ? "" : `, permission:${v.approval[idx]}`;
  return `${prefix} ${del}/${outcomeLabel}${recLabel}${ask}`;
};

export const state = (v) => {
  const liveActive = Object.keys(v.pc)
    .filter((c) => v.procState[c] !== "dead" && v.pc[c] !== "idle")
    .map((c) => `${c}(${v.procState[c]},${v.pc[c]})`);
  const owner =
    v.ownerPid === "none"
      ? liveActive.length === 0
        ? "No owner"
        : `No owner [live: ${liveActive.join(", ")}]`
      : liveActive.length <= 1
        ? `${v.ownerPid} owns (${v.procState[v.ownerPid]}, ${v.pc[v.ownerPid]})`
        : `${v.ownerPid} owns [live: ${liveActive.join(", ")}]`;
  const turns = [];
  for (let i = 1; i <= v.turnCount; i += 1) {
    turns.push(describeTurn(v, i));
  }
  const turnText = turns.length === 0 ? "No turns" : turns.join(" | ");
  return `${owner} — ${turnText}`;
};

export const group = (v) => {
  const liveActive = Object.keys(v.pc).filter(
    (c) => v.procState[c] !== "dead" && v.pc[c] !== "idle",
  );
  if (liveActive.length > 1 || (liveActive.length === 1 && v.ownerPid !== liveActive[0])) {
    return "corrupted";
  }
  if (v.ownerPid !== "none" && v.procState[v.ownerPid] === "dead") return "crashed";
  for (let i = 1; i <= v.turnCount; i += 1) {
    if (
      v.reconciled[i] === "delivered" &&
      (v.turnDelivery[i] === "uncertain" || v.turnOutcome[i] === "uncertain")
    ) {
      return "corrupted";
    }
  }
  if (v.ownerPid !== "none") return "active";
  return "idle";
};

export const colors = {
  idle: "teal",
  active: "blue",
  crashed: "orange",
  corrupted: "pink",
};

export const step = (action, from, to) => {
  const actor = actingClient(from, to);
  switch (action) {
    case "AcquireLease":
      return from.ownerPid !== "none" && from.procState[from.ownerPid] !== "alive"
        ? `${actor} recovers ${from.ownerPid} and acquires project lease`
        : `${actor} acquires project lease`;
    case "ReleaseLease":
      return `${actor} releases project lease`;
    case "RecoverDeadOwnerOnOpen":
      return "client opens database and runs crash recovery";
    case "PrepareTurn": {
      const idx = to.turnCount;
      const cmd = to.turnKind[idx] === "continue" ? "resume/handoff" : "fresh start";
      return `${actor} prepares turn ${idx} (${cmd})`;
    }
    case "StopBeforeSubmit":
      return `${actor} stops turn before provider dispatch`;
    case "BeginSubmitting":
      return `${actor} marks turn submitting`;
    case "DispatchProvider":
      return `${actor} dispatches provider`;
    case "FinishProvider": {
      const idx = from.clientTurn[actor];
      return idx > 0
        ? `${actor} finishes turn ${idx} as ${to.turnDelivery[idx]}/${to.turnOutcome[idx]}`
        : `${actor} finishes provider turn`;
    }
    case "AskApproval":
      return `${actor}'s provider asks for permission (${to.approval[from.clientTurn[actor]]})`;
    case "AnswerApproval": {
      const idx = Object.keys(to.approval).find((i) => from.approval[i] !== to.approval[i]);
      return `client answers the permission request: ${to.approval[idx]}`;
    }
    case "ReplyToProvider":
      return `${actor} sends the stored decision to the provider`;
    case "RequestStop":
      return "client writes durable stop request";
    case "ReconcileTurn": {
      for (let i = 1; i <= to.turnCount; i += 1) {
        if (from.reconciled[i] !== to.reconciled[i]) {
          return `${actor} reconciles turn ${i} as ${to.reconciled[i]}`;
        }
      }
      return `${actor} reconciles turn`;
    }
    case "BecomeUnreadable":
      return `${actor} PID becomes unreadable`;
    case "CrashClient":
      return `${actor} crashes while holding project lease`;
    case "AllClientsCrashed":
      return "all clients crashed";
    default:
      return action;
  }
};
