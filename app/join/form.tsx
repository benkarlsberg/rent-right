"use client";

import { useState, type FormEvent } from "react";

type Home = { id: string; street: string; unitNumber: string; city: string; postalCode: string; matches: boolean };

async function call(token: string, method: string, path: string, body?: Record<string, unknown>) {
  const response = await fetch(`/api/v1/${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) as Record<string, unknown> : {};
  return { status: response.status, json };
}

export function JoinForm({ token, email, status }: { token: string; email: string; status: string }) {
  const [session, setSession] = useState("");
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [linkId, setLinkId] = useState("");
  const [homes, setHomes] = useState<Home[]>([]);
  const [needsConfirm, setNeedsConfirm] = useState(false);
  const [active, setActive] = useState(status === "active");

  async function sendCode(event: FormEvent) {
    event.preventDefault();
    setError("");
    const result = await call("", "POST", "auth/magic", { email });
    if (typeof result.json.devToken === "string" && result.json.devToken) {
      setCode(result.json.devToken);
      setMessage("No mail provider is set, so the sign-in code is shown here. It was not emailed.");
      return;
    }
    if (result.status !== 200) setError(String(result.json.error || "The sign-in email could not be started."));
    else setMessage(result.json.sent ? "Check your email for the sign-in code." : "The sign-in email was not sent.");
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    setError("");
    const result = await call("", "POST", "auth/verify", { token: code });
    const next = typeof result.json.token === "string" ? result.json.token : "";
    if (!next) {
      setError(String(result.json.error || "That sign-in code did not work."));
      return;
    }
    sessionStorage.setItem("rr_tenant_token", next);
    setSession(next);
    setMessage(`Signed in as ${email}.`);
  }

  async function respond(kind: "accept" | "decline", confirmAddress = false, unitId = "") {
    setError("");
    const path = kind === "accept" ? "landlord-invite/accept" : "landlord-invite/decline";
    const result = await call(session, "POST", path, { token, confirmAddress, unitId });
    if (result.status === 409 && result.json.needsConfirm) {
      setNeedsConfirm(true);
      setHomes((result.json.homes as Home[]) || []);
      setError(String(result.json.error || "Confirm the address before accepting."));
      return;
    }
    if (result.status !== 200) {
      setError(String(result.json.error || "That invite could not be updated."));
      return;
    }
    if (kind === "decline") {
      setMessage("You declined this invite. No home was linked.");
      setActive(false);
      return;
    }
    setLinkId(String(result.json.linkId || ""));
    setActive(true);
    setNeedsConfirm(false);
    setMessage("You accepted. Your repair and deposit activity counts toward this landlord's service record as anonymous numbers unless you opt out.");
  }

  async function optOut(event: FormEvent) {
    event.preventDefault();
    setError("");
    const result = await call(session, "POST", "landlord-links/opt-out", { linkId });
    if (result.status !== 200) {
      setError(String(result.json.error || "The opt-out was not saved."));
      return;
    }
    setMessage("Opt-out saved. Your repair and deposit activity no longer counts toward this landlord's service record.");
  }

  return (
    <div className="mt-4 grid gap-4">
      {error && <p className="note-clay" role="alert">{error}</p>}
      {message && <p className="note-pine" role="status">{message}</p>}
      {!session && status === "pending" && (
        <form className="card p-5" onSubmit={code ? verify : sendCode}>
          <p className="text-sm">Sign in with {email}. That is the address this invite was sent to.</p>
          <div className="field mt-3">
            <label htmlFor="code">Sign-in code</label>
            <input id="code" type="text" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" required={Boolean(code)} />
          </div>
          <button className="btn btn-primary" type="submit">{code ? "Sign in" : "Email me a sign-in code"}</button>
        </form>
      )}
      {session && status === "pending" && !active && (
        <div className="card p-5">
          {needsConfirm && (
            <div className="mb-3">
              <p className="text-sm">Your saved homes do not match this invite. Add the invited address, or use one of these homes.</p>
              <ul className="mt-2 text-sm">
                {homes.map((home) => (
                  <li key={home.id}>
                    <button className="btn btn-ghost mt-2" type="button" onClick={() => void respond("accept", true, home.id)}>
                      Use {home.street}{home.unitNumber ? `, ${home.unitNumber}` : ""}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <button className="btn btn-primary" type="button" onClick={() => void respond("accept", needsConfirm)}>Accept</button>
          <button className="btn btn-ghost ml-2" type="button" onClick={() => void respond("decline")}>Decline</button>
        </div>
      )}
      <form id="opt-out" className="card p-5" onSubmit={optOut}>
        <h2 className="text-2xl">Opt out of the service record</h2>
        <p className="mt-2 text-sm">After you accept, this turns the default off. Repair and deposit counts stop going to the landlord&apos;s service record.</p>
        {active && session ? <button className="btn btn-clay mt-3" type="submit">Opt out</button> : <p className="mt-2 text-sm">Accept the invite while signed in, then opt out here.</p>}
      </form>
    </div>
  );
}
