import { authClient } from "./auth-client.ts";

/** Asks Perch to end this browser's session. False when it did not say that it has. */
export async function endSession(ask = () => authClient.signOut()): Promise<boolean> {
  try {
    return !(await ask()).error;
  } catch {
    return false;
  }
}
