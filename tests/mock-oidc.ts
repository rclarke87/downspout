/** A tiny OpenID Connect provider for the tests and the smoke run. It signs in whoever `claims` describes, at once. */
export interface MockOptions {
  /** Merged into the id_token; undefined removes a claim. */
  claims: Record<string, unknown>;
  /** Changes the signed token before it is returned. */
  tamper: ((token: string) => string | Promise<string>) | null;
  /** Merged into the discovery document. */
  discovery: Record<string, unknown>;
  down: boolean;
}
export const CLIENT = { id: "downspout", secret: "mock-secret-mock-secret-mock-secret" };
const b64 = (v: string | ArrayBuffer): string => Buffer.from(v as string).toString("base64url");

export async function startMockOidc() {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", use: "sig", alg: "RS256" };
  const opts: MockOptions = { claims: {}, tamper: null, discovery: {}, down: false };
  const codes = new Map<string, { nonce: string; challenge: string; redirect: string }>();
  const seen = { authorize: null as URLSearchParams | null, token: null as URLSearchParams | null };
  const sign = async (claims: Record<string, unknown>, header: Record<string, unknown> = { alg: "RS256", kid: "k1", typ: "JWT" }): Promise<string> => {
    const body = `${b64(JSON.stringify(header))}.${b64(JSON.stringify(claims))}`;
    return `${body}.${b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(body)))}`;
  };
  const server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(req): Promise<Response> {
      if (opts.down) return new Response("down", { status: 503 });
      const u = new URL(req.url), base: string = `http://127.0.0.1:${server.port}`, issuer = `${base}/application/o/downspout/`;
      if (u.pathname === "/application/o/downspout/.well-known/openid-configuration") {
        return Response.json({
          issuer, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks`,
          id_token_signing_alg_values_supported: ["RS256"], token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
          scopes_supported: ["openid", "profile"], ...opts.discovery,
        });
      }
      if (u.pathname === "/jwks") return Response.json({ keys: [jwk] });
      if (u.pathname === "/authorize") {
        const q = seen.authorize = u.searchParams, code = crypto.randomUUID();
        codes.set(code, { nonce: q.get("nonce")!, challenge: q.get("code_challenge")!, redirect: q.get("redirect_uri")! });
        const back = new URL(q.get("redirect_uri")!);
        back.searchParams.set("code", code); back.searchParams.set("state", q.get("state")!);
        return Response.redirect(back.href, 302);
      }
      if (u.pathname === "/token") {
        const f = seen.token = new URLSearchParams(await req.text()), c = codes.get(f.get("code") ?? "");
        codes.delete(f.get("code") ?? "");
        const challenge = b64(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(f.get("code_verifier") ?? "")));
        const basic = req.headers.get("authorization") === "Basic " + Buffer.from(`${CLIENT.id}:${CLIENT.secret}`).toString("base64");
        const authed = basic || (f.get("client_id") === CLIENT.id && f.get("client_secret") === CLIENT.secret);
        if (!c || !authed || c.challenge !== challenge || c.redirect !== f.get("redirect_uri")) return Response.json({ error: "invalid_grant" }, { status: 400 });
        const now = Math.floor(Date.now() / 1000);
        const token = await sign({ iss: issuer, aud: CLIENT.id, sub: "user-1", iat: now, exp: now + 300, nonce: c.nonce, preferred_username: "sam", ...opts.claims });
        return Response.json({ access_token: "x", token_type: "Bearer", id_token: opts.tamper ? await opts.tamper(token) : token });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { opts, seen, sign, issuer: `http://127.0.0.1:${server.port}/application/o/downspout/`, stop: () => server.stop(true) };
}
