export const title = "A trade from the agent to the brokerage";

const sentOf = (v) => v.sent.a + v.sent.b;
const inflight = (v) => v.phase.a === "inflight" || v.phase.b === "inflight";

export const state = (v) => {
  const sent = sentOf(v);
  if (v.badRevoke) return "Sent after the key was revoked";
  if (sent > 1) return "A second order sent";
  if (v.badRules) return "Sent against the rules";
  if (v.skew && sent > 0) return "Sent on a mismatched contract";
  if (sent === 1) return "Order at the brokerage";
  if (inflight(v)) return "Sending";
  if (v.acked) return "Key revoked";
  if (v.decision === "stopped") return "Blocked";
  if (v.decision === "allowed") return "Allowed";
  return "Proposed";
};

export const step = (action, from, to) => {
  const name = String(action);
  if (name === "DropReply") return null;
  if (name.startsWith("Connect")) return "a bot links";
  if (name.startsWith("Deliver")) return "Galore asks for the order";
  if (name.startsWith("BeginSubmit")) return "the broker link starts the send";
  if (name.startsWith("FinishSubmit")) return "the brokerage receives the order";
  if (name === "GaloreCheck" && to.decision === "allowed") return "the check allows it";
  if (name === "GaloreCheck") return "the check blocks it";
  if (name === "ChangeRules") return "the approved rules change";
  if (name === "AckRevoke") return "the key revocation arrives";
  if (name === "ContractSkew") return "the API contract does not match";
  return null;
};

export const group = (v) => {
  const sent = sentOf(v);
  if (v.badRevoke || v.badRules || sent > 1 || (v.skew && sent > 0)) return "Breaks a rule";
  return "On the path";
};

export const colors = {
  "Breaks a rule": "orange",
  "On the path": "teal",
};
