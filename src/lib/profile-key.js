// The user preference that says which team member a signed-in person is: the
// profile they pick the first time they open the app. The browser keeps a
// copy in localStorage under the same name, and the server reads it to file a
// person's comments under them (AB-83).
//
// Plain JavaScript so client components, route handlers and `node --test`
// can all import it.

export const PROFILE_MEMBER_KEY = "agentboard-profile-member-id";

/**
 * The member id a stored profile preference holds, or null. Values are stored
 * as JSON text ("42"); anything that isn't a positive whole number is no
 * profile.
 *
 * @param {unknown} stored
 * @returns {number | null}
 */
export function profileMemberIdFrom(stored) {
  let value = stored;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}
