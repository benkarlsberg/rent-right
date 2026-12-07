"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Logo } from "@/components/logo";

type Json = Record<string, unknown>;

async function call(token: string, method: string, path: string, body?: Json) {
  const response = await fetch(`/api/v1/${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  const json = text ? JSON.parse(text) as Json : {};
  return { status: response.status, json };
}

export default function LandlordPage() {
  const [token, setToken] = useState("");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [portal, setPortal] = useState<"unknown" | "off" | "on">("unknown");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [properties, setProperties] = useState<Json[]>([]);
  const [units, setUnits] = useState<Json[]>([]);
  const [invites, setInvites] = useState<Json[]>([]);
  const [property, setProperty] = useState({ name: "", street: "", city: "Los Angeles", region: "CA", postalCode: "" });
  const [unit, setUnit] = useState({ propertyId: "", unitNumber: "" });
  const [invite, setInvite] = useState({ landlordUnitId: "", email: "" });
  const [lastInvite, setLastInvite] = useState<Json | null>(null);
  const [record, setRecord] = useState<Json | null>(null);

  useEffect(() => {
    const saved = sessionStorage.getItem("rr_landlord_token") || "";
    void call("", "GET", "landlord/me").then(async (result) => {
      if (result.status === 404) {
        setPortal("off");
        return;
      }
      setPortal("on");
      if (!saved) return;
      setToken(saved);
      const [props, unitRows, inviteRows, recordRow] = await Promise.all([
        call(saved, "GET", "landlord/properties"),
        call(saved, "GET", "landlord/units"),
        call(saved, "GET", "landlord/invites"),
        call(saved, "GET", "landlord/record"),
      ]);
      if (props.status === 200) setProperties((props.json.properties as Json[]) || []);
      if (unitRows.status === 200) setUnits((unitRows.json.units as Json[]) || []);
      if (inviteRows.status === 200) setInvites((inviteRows.json.invites as Json[]) || []);
      if (recordRow.status === 200) setRecord(recordRow.json);
    }).catch(() => setError("The landlord page could not reach the server."));
  }, []);

  async function refresh(nextToken: string) {
    const [props, unitRows, inviteRows, recordRow] = await Promise.all([
      call(nextToken, "GET", "landlord/properties"),
      call(nextToken, "GET", "landlord/units"),
      call(nextToken, "GET", "landlord/invites"),
      call(nextToken, "GET", "landlord/record"),
    ]);
    if (props.status === 200) setProperties((props.json.properties as Json[]) || []);
    if (unitRows.status === 200) setUnits((unitRows.json.units as Json[]) || []);
    if (inviteRows.status === 200) setInvites((inviteRows.json.invites as Json[]) || []);
    if (recordRow.status === 200) setRecord(recordRow.json);
    const problem = [props, unitRows, inviteRows].find((item) => item.status !== 200);
    if (problem) setError(String(problem.json.error || "The landlord lists could not be loaded."));
  }

  async function sendCode(event: FormEvent) {
    event.preventDefault();
    setError("");
    const result = await call("", "POST", "auth/magic", { email });
    if (result.status !== 200) {
      setError(String(result.json.error || "The sign-in email could not be started."));
      return;
    }
    if (typeof result.json.devToken === "string" && result.json.devToken) {
      setCode(result.json.devToken);
      setMessage("No mail provider is set, so the sign-in code is shown here. It was not emailed.");
      return;
    }
    setMessage(result.json.sent ? "Check your email for the sign-in code." : "The sign-in email was not sent. Ask for a new code.");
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
    const signup = await call(next, "POST", "landlord/signup", { name });
    if (signup.status === 404) {
      setPortal("off");
      setError("The landlord portal is off. Set LANDLORD_PORTAL=on and restart the server.");
      return;
    }
    if (signup.status !== 200) {
      setError(String(signup.json.error || "The landlord account was not created."));
      return;
    }
    sessionStorage.setItem("rr_landlord_token", next);
    setToken(next);
    setMessage(signup.json.created ? "Landlord account created." : "This sign-in already has a landlord account.");
    await refresh(next);
  }

  async function addProperty(event: FormEvent) {
    event.preventDefault();
    setError("");
    const result = await call(token, "POST", "landlord/properties", property);
    if (result.status !== 200) {
      setError(String(result.json.error || "The property was not saved."));
      return;
    }
    setMessage("Property saved.");
    await refresh(token);
  }

  async function addUnit(event: FormEvent) {
    event.preventDefault();
    setError("");
    const result = await call(token, "POST", "landlord/units", unit);
    if (result.status !== 200) {
      setError(String(result.json.error || "The unit was not saved."));
      return;
    }
    setMessage("Unit saved.");
    await refresh(token);
  }

  async function endLink(linkId: string) {
    setError("");
    const result = await call(token, "POST", "landlord-links/end", { linkId });
    if (result.status !== 200) {
      setError(String(result.json.error || "The link was not ended."));
      return;
    }
    setMessage("The link is ended. Past service-record counts stay.");
    await refresh(token);
  }

  async function sendInvite(event: FormEvent) {
    event.preventDefault();
    setError("");
    const result = await call(token, "POST", "landlord/invites", invite);
    if (result.status !== 200) {
      setError(String(result.json.error || "The invite was not created."));
      return;
    }
    setLastInvite(result.json);
    setMessage("Invite created.");
    await refresh(token);
  }

  return (
    <main id="main" className="mx-auto max-w-lg px-4 py-10">
      <Logo />
      <h1 className="mt-4 text-4xl">Landlord portal</h1>
      <p className="mt-2 text-sm text-mute">You add the property and invite the tenant. The tenant has to accept before the home is linked. You are not added to their household.</p>
      {portal === "off" && <p className="note-clay mt-4" role="alert">The landlord portal is off. Set LANDLORD_PORTAL=on and restart the server.</p>}
      {error && <p className="note-clay mt-4" role="alert">{error}</p>}
      {message && <p className="note-pine mt-4" role="status">{message}</p>}

      {portal === "on" && !token && (
        <form className="card mt-4 p-5" onSubmit={code ? verify : sendCode}>
          <div className="field">
            <label htmlFor="email">Email</label>
            <input id="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" required />
          </div>
          <div className="field">
            <label htmlFor="name">Name</label>
            <input id="name" type="text" value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" />
          </div>
          {code && (
            <div className="field">
              <label htmlFor="code">Sign-in code</label>
              <input id="code" type="text" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="one-time-code" required />
            </div>
          )}
          <button className="btn btn-primary" type="submit">{code ? "Create landlord account" : "Email me a sign-in code"}</button>
        </form>
      )}

      {token && (
        <div className="mt-4 grid gap-4">
          <form className="card p-5" onSubmit={addProperty}>
            <h2 className="text-2xl">Property</h2>
            <div className="field mt-3"><label htmlFor="property-name">Name</label><input id="property-name" type="text" value={property.name} onChange={(event) => setProperty({ ...property, name: event.target.value })} /></div>
            <div className="field"><label htmlFor="street">Street</label><input id="street" type="text" value={property.street} onChange={(event) => setProperty({ ...property, street: event.target.value })} required /></div>
            <div className="field"><label htmlFor="city">City</label><input id="city" type="text" value={property.city} onChange={(event) => setProperty({ ...property, city: event.target.value })} required /></div>
            <div className="field"><label htmlFor="region">State</label><input id="region" type="text" value={property.region} onChange={(event) => setProperty({ ...property, region: event.target.value })} /></div>
            <div className="field"><label htmlFor="zip">ZIP</label><input id="zip" type="text" inputMode="numeric" value={property.postalCode} onChange={(event) => setProperty({ ...property, postalCode: event.target.value })} required /></div>
            <button className="btn btn-primary" type="submit">Save property</button>
            <ul className="mt-3 text-sm">
              {properties.map((item) => <li key={String(item.id)}>{String(item.name)} — {String(item.street)}</li>)}
            </ul>
          </form>

          <form className="card p-5" onSubmit={addUnit}>
            <h2 className="text-2xl">Unit</h2>
            <div className="field mt-3">
              <label htmlFor="property">Property</label>
              <select id="property" value={unit.propertyId} onChange={(event) => setUnit({ ...unit, propertyId: event.target.value })} required>
                <option value="">Choose</option>
                {properties.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.name)}</option>)}
              </select>
            </div>
            <div className="field"><label htmlFor="unit-number">Unit number</label><input id="unit-number" type="text" value={unit.unitNumber} onChange={(event) => setUnit({ ...unit, unitNumber: event.target.value })} /></div>
            <button className="btn btn-primary" type="submit">Save unit</button>
            <ul className="mt-3 text-sm">
              {units.map((item) => <li key={String(item.id)}>{String(item.street)}{item.unitNumber ? `, ${String(item.unitNumber)}` : ""}</li>)}
            </ul>
          </form>

          <form className="card p-5" onSubmit={sendInvite}>
            <h2 className="text-2xl">Invite a tenant</h2>
            <p className="mt-2 text-sm">The email says their repair and deposit activity counts toward your service record as anonymous numbers, and it links to the opt-out.</p>
            <div className="field mt-3">
              <label htmlFor="invite-unit">Unit</label>
              <select id="invite-unit" value={invite.landlordUnitId} onChange={(event) => setInvite({ ...invite, landlordUnitId: event.target.value })} required>
                <option value="">Choose</option>
                {units.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.street)}{item.unitNumber ? `, ${String(item.unitNumber)}` : ""}</option>)}
              </select>
            </div>
            <div className="field"><label htmlFor="tenant-email">Tenant email</label><input id="tenant-email" type="email" value={invite.email} onChange={(event) => setInvite({ ...invite, email: event.target.value })} required /></div>
            <button className="btn btn-primary" type="submit">Send invite</button>
            {lastInvite?.link ? (
              <div className="note-pine mt-3 text-sm">
                <p>{String(lastInvite.emailDetail || "")}</p>
                <p className="mt-2">{String(lastInvite.notice || "")}</p>
                <p className="mt-2">Invite link: <a className="underline" href={String(lastInvite.link)}>{String(lastInvite.link)}</a></p>
              </div>
            ) : null}
            <ul className="mt-3 text-sm">
              {invites.map((item) => (
                <li key={String(item.id)} className="mt-2">
                  {String(item.invitedEmail)} — {String(item.status)}
                  {item.address ? ` — ${String(item.address)}` : ""}
                  {item.status === "active" ? (
                    <button className="btn btn-ghost ml-2" type="button" onClick={() => void endLink(String(item.id))}>End link</button>
                  ) : null}
                </li>
              ))}
            </ul>
          </form>

          {record ? (
            <section className="card p-5">
              <h2 className="text-2xl">Service record</h2>
              <p className="mt-2 text-sm">These are counts only. No names, no star rating.</p>
              {record.publicReady === false ? <p className="note-gold mt-3">{String(record.message)}</p> : null}
              <p className="mt-3 text-sm">Repairs: {String(record.repairCount)} across {String(record.tenancyCount)} tenancies. Tenants confirmed {String(record.repairsFixed)} fixed.</p>
              <p className="mt-2 text-sm">
                {record.responseMedianSeconds == null
                  ? "No first response is logged yet."
                  : `Median first response ${Math.round(Number(record.responseMedianSeconds) / 60)} minutes. Average ${Math.round(Number(record.responseAvgSeconds) / 60)} minutes.`}
              </p>
              {record.depositReturns ? <p className="mt-2 text-sm">Deposit returns on time: {String((record.depositReturns as Json).onTime)} of {String((record.depositReturns as Json).total)}.</p> : null}
              {record.landlordId ? <p className="mt-3 text-sm"><a className="underline" href={`/landlord/record/${String(record.landlordId)}`}>Public service record</a></p> : null}
            </section>
          ) : null}
        </div>
      )}
    </main>
  );
}
