export const title = "An AI trade";

export const state = (v) => {
  if (v.submits > 0 && v.decision !== "allowed") return "Order sent without an allow";
  if (v.submits > 0) return "Order sent";
  if (v.decision === "allowed") return "Allowed";
  if (v.decision === "none") return "Proposed";
  return "Blocked";
};

export const step = (action, from, to) => {
  if (action === "GaloreCheck" && to.decision === "allowed") return "the check allows it";
  if (action === "GaloreCheck") return "the check blocks it";
  if (action === "RunBotSubmit") return "the broker link sends the order";
  return null;
};

export const group = (v) => (v.submits > 0 && v.decision !== "allowed" ? "Breaks the rule" : "On the path");

export const colors = {
  "Breaks the rule": "orange",
  "On the path": "teal",
};
