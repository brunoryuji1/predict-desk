const ts = () => new Date().toISOString().slice(11, 23);
const debugOn = process.env.DEBUG === "1";

export const log = {
  info: (...a: unknown[]) => console.log(`${ts()} INFO `, ...a),
  warn: (...a: unknown[]) => console.warn(`${ts()} WARN `, ...a),
  error: (...a: unknown[]) => console.error(`${ts()} ERROR`, ...a),
  debug: (...a: unknown[]) => debugOn && console.log(`${ts()} DEBUG`, ...a),
};
