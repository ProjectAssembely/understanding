export const greet = async (name) => `hello ${shout(name)}`;

export function shout(s) {
  return s.toUpperCase();
}
