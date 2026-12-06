import { createAutocompleteClient } from "@hyperwrite/autocomplete";
import { autocompleteSession } from "./auth";

/**
 * One client for the console's single composer.
 *
 * It lives at module scope on purpose. Disposing it from a React effect cleanup
 * breaks the editor under StrictMode: development mounts, unmounts and remounts,
 * and `dispose()` latches the client into a dead state that the remounted
 * component keeps using (its provider then fails with "disposed" and no request
 * is ever made). Signing out calls resetSession instead, which drops the cached
 * browser token without killing the transport.
 */
let client: ReturnType<typeof createAutocompleteClient> | null = null;

export function getAutocompleteClient(): ReturnType<typeof createAutocompleteClient> {
  client ??= createAutocompleteClient({
    baseUrl: "https://autocomplete.dev",
    getSession: autocompleteSession,
  });
  return client;
}

/** Drop cached credentials when the operator signs out or changes. */
export function resetAutocompleteClient(): void {
  client?.resetSession();
}
