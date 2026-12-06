export const title = "A key revoked while the bot is linked";

export const state = (v) => {
  if (v.phase === "start") return v.access === "read_only" || v.access === "not_accepted"
    ? "Key cannot trade"
    : "Ready to link";
  if (v.phase === "waiting") return "Waiting on the other computer";
  if (v.phase === "linked" && v.submits === 0) return "Linked";
  if (v.phase === "linked" && v.submits === 1) return "Order sent";
  if (v.phase === "linked") return "A second order sent";
  if (v.phase === "stopped") return "Stopped";
  if (v.phase === "revoked" && v.submits > 1) return "Revoked after a second order";
  if (v.phase === "revoked" && v.submits === 1) return "Revoked after an order";
  if (v.phase === "revoked") return "Key revoked";
  return "Linked";
};

export const group = (v) => (v.submits > 1 ? "Breaks the rule" : "On the path");

export const colors = {
  "Breaks the rule": "orange",
  "On the path": "teal",
};

export const step = (action, from, to) => {
  if (action === "StopForAccess") return "the key cannot trade";
  if (action === "ConnectOk") return "the bot links";
  if (action === "ConnectConflict") return "another computer already has it";
  if (action === "ConnectUnauthorized") return "Galore refuses the key";
  if (action === "PollSubmit") return "an order is sent";
  if (action === "PollRevoked") return "the key is revoked";
  if (action === "Done") return null;
  return null;
};
