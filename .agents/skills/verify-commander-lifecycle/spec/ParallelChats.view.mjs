export const title = "Concurrent chats under one root lease";
export function state({ reserved, stops, aborted }) {
  if (!reserved.length) return "Root available";
  const count = reserved.length === 1 ? "One request" : "Two chats";
  if (stops.length > aborted.length) return count + " with Stop pending";
  return aborted.length ? count + " cancelling" : count;
}
export function step(action) {
  return {
    Reserve: "start request",
    Prepare: "record turn",
    RequestStop: "request Stop",
    ObserveStop: "cancel matching turn",
    Release: "finish request",
  }[action];
}
