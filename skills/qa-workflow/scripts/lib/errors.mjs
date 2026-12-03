export const VERSION = "0.4.0-rc.2";

export class Fault extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function need(ok, code, message, details = {}) {
  if (!ok) throw new Fault(code, message, details);
}

export const object = (x) =>
  x !== null && typeof x === "object" && !Array.isArray(x);
