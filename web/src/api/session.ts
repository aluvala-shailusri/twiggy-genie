/**
 * Which sign-in a request belongs to. The number changes every time the visitor's session changes
 * (signing in, signing out, losing it, or turning out to be someone else), and every request records
 * the number it was sent under. A 401 can then only end the session that sent it: one that arrives late,
 * after another person signed in on the same tab, belongs to a session that is already gone.
 */
let generation = 0;
export const currentSession = () => generation;
export const endSession = () => ++generation;
/** Anything that remembers the session it was sent under, such as a failed request. */
export interface FromSession {
  readonly session: number;
}
