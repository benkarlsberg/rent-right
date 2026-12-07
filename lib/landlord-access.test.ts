import { randomUUID } from "crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hashToken, signSession } from "@/lib/crypto";
import { addLedger, createNamedUser, createUnit, deleteUserAccount, insertDeadline, insertLog, insertMessage, saveFile, type UnitInput } from "@/lib/db";
import { LANDLORD_RECORD_NOTICE, landlordInviteLetter } from "@/lib/email";
import { handlePhone } from "@/lib/phone-api";
import { LANDLORD_INVITE_DAILY_CAP, NOT_ENOUGH_HISTORY } from "@/lib/landlord-portal";
import { getSql } from "@/lib/pg";

const auth = vi.hoisted(() => ({ authorization: "" }));
const portalFlag = process.env.LANDLORD_PORTAL;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => undefined,
    set: () => {},
    delete: () => {},
  }),
  headers: async () => ({
    get: (name: string) => (name.toLowerCase() === "authorization" ? auth.authorization || null : null),
  }),
}));

afterEach(() => {
  if (portalFlag === undefined) delete process.env.LANDLORD_PORTAL;
  else process.env.LANDLORD_PORTAL = portalFlag;
  delete process.env.RESEND_API_KEY;
  delete process.env.RESEND_FROM;
  vi.restoreAllMocks();
});

function tokenFor(userId: string) {
  auth.authorization = `Bearer ${signSession(userId)}`;
  return auth.authorization;
}

async function api(userId: string, method: string, path: string, body?: unknown) {
  tokenFor(userId);
  const response = await handlePhone(
    new Request(`http://localhost/api/v1/${path}`, {
      method,
      headers: { authorization: auth.authorization, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    path.split("?")[0].split("/").filter(Boolean),
  );
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) as Record<string, unknown> : null, text };
}

async function queryAs(userId: string, sql: string, params: unknown[] = []) {
  return getSql().begin(async (tx) => {
    await tx.unsafe("select set_config('request.jwt.claim.sub', $1, true)", [userId]);
    await tx.unsafe("set local role authenticated");
    return tx.unsafe(sql, params as never[]);
  });
}

function unitInput(street: string, landlordEmail: string): UnitInput {
  return {
    street,
    unitNumber: "2",
    city: "Los Angeles",
    postalCode: "90026",
    region: "Los Angeles County",
    jurisdiction: "city_la",
    jurisdictionConfirmed: true,
    rsoStatus: "unsure",
    rstpoTier: "unsure",
    landlordName: "Landlord",
    landlordEmail,
    landlordPhone: "",
    rentCents: 180_000,
    depositCents: 180_000,
    moveInDate: "2024-05-01",
    leaseEndDate: null,
  };
}

function inviteToken(link: unknown): string {
  const value = String(link || "");
  const token = value.split("/").pop() || "";
  return decodeURIComponent(token);
}

async function openLandlord(email: string, name: string) {
  const user = await createNamedUser(email, name);
  const signup = await api(user.id, "POST", "landlord/signup", { name });
  expect(signup.status).toBe(200);
  expect(signup.json?.created).toBe(true);
  return user;
}

describe("landlord access", () => {
  it("returns 404 for landlord routes unless LANDLORD_PORTAL is exactly on", async () => {
    const suffix = randomUUID().slice(0, 8);
    const user = await createNamedUser(`flag-${suffix}@example.com`, "Ada Tenant");
    const routes: [string, string][] = [
      ["GET", "landlord/me"],
      ["POST", "landlord/signup"],
      ["GET", "landlord/properties"],
      ["POST", "landlord/properties"],
      ["GET", "landlord/units"],
      ["POST", "landlord/units"],
      ["GET", "landlord/invites"],
      ["POST", "landlord/invites"],
      ["GET", "landlord-invite?token=abc"],
      ["POST", "landlord-invite/accept"],
      ["POST", "landlord-invite/decline"],
      ["POST", "landlord-links/opt-out"],
      ["POST", "landlord-links/end"],
      ["GET", "landlord/record"],
      ["GET", "landlord/record/11111111-1111-4111-8111-111111111111"],
    ];
    for (const value of [undefined, "", "true", "1", "ON", "On"] as const) {
      if (value === undefined) delete process.env.LANDLORD_PORTAL;
      else process.env.LANDLORD_PORTAL = value;
      for (const [method, path] of routes) {
        const hidden = await api(user.id, method, path, method === "POST" ? {} : undefined);
        expect(hidden.status).toBe(404);
      }
    }
  });

  it("returns 403 when the signed-in user has no landlord account", async () => {
    process.env.LANDLORD_PORTAL = "on";
    const suffix = randomUUID().slice(0, 8);
    const user = await createNamedUser(`plain-${suffix}@example.com`, "Blair Tenant");
    const denied = await api(user.id, "GET", "landlord/me");
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.json)).toMatch(/landlord account/i);
    const properties = await api(user.id, "GET", "landlord/properties");
    expect(properties.status).toBe(403);
    expect(JSON.stringify(properties.json)).toMatch(/landlord account/i);
  });

  it("signs a landlord up and hides another landlord's properties", async () => {
    process.env.LANDLORD_PORTAL = "on";
    const suffix = randomUUID().slice(0, 8);
    const first = await openLandlord(`owner-a-${suffix}@example.com`, "Logan Owner");
    const second = await openLandlord(`owner-b-${suffix}@example.com`, "Mina Owner");
    const again = await api(first.id, "POST", "landlord/signup", { name: "Logan Owner" });
    expect(again.status).toBe(200);
    expect(again.json?.created).toBe(false);

    const property = await api(first.id, "POST", "landlord/properties", {
      name: "Echo house",
      street: `${suffix} Echo Park Ave`,
      city: "Los Angeles",
      region: "CA",
      postalCode: "90026",
    });
    expect(property.status).toBe(200);
    const hidden = await api(second.id, "GET", "landlord/properties");
    expect(hidden.status).toBe(200);
    expect(JSON.stringify(hidden.json)).not.toContain(`${suffix} Echo Park Ave`);
    const rows = await queryAs(second.id, "select id from public.landlord_properties where landlord_user_id = $1", [first.id]);
    expect(rows).toHaveLength(0);
    const own = await api(first.id, "GET", "landlord/properties");
    expect(JSON.stringify(own.json)).toContain(`${suffix} Echo Park Ave`);
  });

  it("invites a tenant, then keeps the landlord out of the home before and after acceptance", async () => {
    process.env.LANDLORD_PORTAL = "on";
    process.env.RESEND_API_KEY = "re_test";
    process.env.RESEND_FROM = "Rent Right <mail@example.com>";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ id: "mail-1" }), { status: 200 }));
    const suffix = randomUUID().slice(0, 8);
    const street = `${suffix} Echo Park Ave`;
    const landlord = await openLandlord(`owner-${suffix}@example.com`, "Logan Owner");
    const tenant = await createNamedUser(`tenant-${suffix}@example.com`, "Ada Tenant");
    const stranger = await createNamedUser(`stranger-${suffix}@example.com`, "Blair Tenant");
    const property = await api(landlord.id, "POST", "landlord/properties", {
      name: "Echo house",
      street,
      city: "Los Angeles",
      region: "CA",
      postalCode: "90026",
    });
    expect(property.status).toBe(200);
    const landlordUnit = await api(landlord.id, "POST", "landlord/units", { propertyId: property.json?.id, unitNumber: "2" });
    expect(landlordUnit.status).toBe(200);
    const home = await createUnit(tenant.id, unitInput(street, landlord.email));
    const fileId = await saveFile(tenant.id, home.id, "lease.txt", "text/plain", Buffer.from("tenant-private-lease"));
    await addLedger(tenant.id, home.id, {
      amountCents: 180_000,
      periodStart: "2026-10-01",
      periodEnd: "2026-10-31",
      paidOn: "2026-10-01",
      method: "check",
      notes: `rent-${suffix}`,
      receiptFileId: null,
    });
    await insertLog({
      unitId: home.id,
      userId: tenant.id,
      type: "repair",
      description: `Private repair ${suffix}`,
      eventDate: "2026-10-01",
    });
    await insertMessage({
      unitId: home.id,
      userId: tenant.id,
      direction: "outbound",
      fromEmail: "relay@rentright.local",
      toEmail: landlord.email,
      subject: `Leak ${suffix}`,
      body: `Private note ${suffix}`,
      deliveryStatus: "local_only",
    });

    const created = await api(landlord.id, "POST", "landlord/invites", { landlordUnitId: landlordUnit.json?.id, email: tenant.email });
    expect(created.status).toBe(200);
    expect(created.json?.sent).toBe(true);
    const mailed = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body)) as { text: string; to: string[] };
    expect(mailed.to).toEqual([tenant.email]);
    expect(mailed.text).toContain(LANDLORD_RECORD_NOTICE);
    expect(mailed.text).toContain("#opt-out");
    const letter = landlordInviteLetter({
      landlordName: "Logan Owner",
      address: street,
      joinUrl: String(created.json?.link),
      optOutUrl: String(created.json?.optOutUrl),
    });
    expect(letter.text).toContain("anonymous numbers");
    const token = inviteToken(created.json?.link);

    async function hiddenRecords() {
      expect(await queryAs(landlord.id, "select id from public.units where id = $1", [home.id])).toHaveLength(0);
      expect(await queryAs(landlord.id, "select id from public.log_entries where unit_id = $1", [home.id])).toHaveLength(0);
      expect(await queryAs(landlord.id, "select id from public.messages where unit_id = $1", [home.id])).toHaveLength(0);
      expect(await queryAs(landlord.id, "select id from public.ledger_entries where unit_id = $1", [home.id])).toHaveLength(0);
      expect(await queryAs(landlord.id, "select id from public.files where id = $1", [fileId])).toHaveLength(0);
    }
    await hiddenRecords();
    const preview = await api(stranger.id, "GET", `landlord-invite?token=${encodeURIComponent(token)}`);
    expect(preview.status).toBe(200);
    const previewText = JSON.stringify(preview.json);
    expect(previewText).not.toContain(`Private repair ${suffix}`);
    expect(previewText).not.toContain(`Private note ${suffix}`);
    expect(previewText).not.toContain("tenant-private-lease");

    const wrong = await api(stranger.id, "POST", "landlord-invite/accept", { token });
    expect(wrong.status).toBe(403);
    expect(JSON.stringify(wrong.json)).toContain(tenant.email);
    expect(JSON.stringify(wrong.json)).toContain(stranger.email);

    const declineInvite = await api(landlord.id, "POST", "landlord/invites", { landlordUnitId: landlordUnit.json?.id, email: `decline-${suffix}@example.com` });
    expect(declineInvite.status).toBe(200);
    const declineToken = inviteToken(declineInvite.json?.link);
    const decliner = await createNamedUser(`decline-${suffix}@example.com`, "Dee Client");
    const declined = await api(decliner.id, "POST", "landlord-invite/decline", { token: declineToken });
    expect(declined.status).toBe(200);
    expect(declined.json?.status).toBe("declined");

    const expiredInvite = await api(landlord.id, "POST", "landlord/invites", { landlordUnitId: landlordUnit.json?.id, email: `old-${suffix}@example.com` });
    expect(expiredInvite.status).toBe(200);
    const expiredToken = inviteToken(expiredInvite.json?.link);
    await getSql()`update landlord_links set expires_at = now() - interval '1 day' where token_hash = ${hashToken(expiredToken)}`;
    const expiredUser = await createNamedUser(`old-${suffix}@example.com`, "Old Client");
    const expired = await api(expiredUser.id, "POST", "landlord-invite/accept", { token: expiredToken });
    expect(expired.status).toBe(400);
    expect(JSON.stringify(expired.json)).toMatch(/expired/i);

    const accepted = await api(tenant.id, "POST", "landlord-invite/accept", { token });
    expect(accepted.status).toBe(200);
    expect(accepted.json?.status).toBe("active");
    expect(accepted.json?.unitId).toBe(home.id);
    await hiddenRecords();
    const memberFlag = await queryAs(landlord.id, "select public.is_unit_member($1) as member", [home.id]);
    expect(memberFlag[0].member).toBe(false);
    const membership = await getSql()`select user_id from unit_members where unit_id = ${home.id} and user_id = ${landlord.id}`;
    expect(membership).toHaveLength(0);
    await getSql()`update landlord_links set expires_at = now() - interval '2 days' where id = ${String(accepted.json?.linkId)}`;
    const stillLandlord = await queryAs(landlord.id, "select public.is_unit_landlord($1) as landlord", [home.id]);
    expect(stillLandlord[0].landlord).toBe(true);

    const invites = await api(landlord.id, "GET", "landlord/invites");
    expect(JSON.stringify(invites.json)).not.toContain(`Private repair ${suffix}`);
    expect(JSON.stringify(invites.json)).not.toContain(`Private note ${suffix}`);

    const opted = await api(tenant.id, "POST", "landlord-links/opt-out", { linkId: accepted.json?.linkId });
    expect(opted.status).toBe(200);
    expect(opted.json?.recordConsent).toBe(false);
    expect(opted.json?.recordOptedOutAt).toBeTruthy();
    const consent = await getSql()`select record_consent, record_opted_out_at from landlord_links where id = ${String(accepted.json?.linkId)}`;
    expect(consent[0].record_consent).toBe(false);
    expect(consent[0].record_opted_out_at).toBeTruthy();

    await expect(queryAs(landlord.id, "delete from public.landlord_accounts where user_id = $1", [landlord.id])).rejects.toThrow(/row-level security|permission denied/i);
    await expect(queryAs(landlord.id, "delete from public.landlord_properties where landlord_user_id = $1", [landlord.id])).rejects.toThrow(/row-level security|permission denied/i);
    await expect(queryAs(landlord.id, "delete from public.landlord_units where landlord_user_id = $1", [landlord.id])).rejects.toThrow(/row-level security|permission denied/i);
    await expect(queryAs(landlord.id, "delete from public.landlord_links where landlord_user_id = $1", [landlord.id])).rejects.toThrow(/row-level security|permission denied/i);
    await expect(queryAs(
      tenant.id,
      "insert into public.landlord_links (landlord_user_id, landlord_unit_id, invited_email, token_hash, status, expires_at) values ($1, $2, $3, $4, 'active', now() + interval '1 day')",
      [tenant.id, landlordUnit.json?.id, tenant.email, hashToken(randomUUID())],
    )).rejects.toThrow(/row-level security/i);
  });

  it("refuses another invite after the daily cap", async () => {
    process.env.LANDLORD_PORTAL = "on";
    const suffix = randomUUID().slice(0, 8);
    const landlord = await openLandlord(`cap-${suffix}@example.com`, "Cap Owner");
    const property = await api(landlord.id, "POST", "landlord/properties", {
      street: `${suffix} Cap St`,
      city: "Los Angeles",
      region: "CA",
      postalCode: "90026",
    });
    const landlordUnit = await api(landlord.id, "POST", "landlord/units", { propertyId: property.json?.id, unitNumber: "1" });
    expect(landlordUnit.status).toBe(200);
    for (let index = 0; index < LANDLORD_INVITE_DAILY_CAP; index += 1) {
      await getSql()`
        insert into landlord_links (landlord_user_id, landlord_unit_id, invited_email, token_hash, status, initiated_by, expires_at)
        values (${landlord.id}, ${String(landlordUnit.json?.id)}, ${`cap-${index}-${suffix}@example.com`}, ${hashToken(`cap-${index}-${suffix}`)}, 'pending', 'landlord', now() + interval '14 days')
      `;
    }
    const blocked = await api(landlord.id, "POST", "landlord/invites", { landlordUnitId: landlordUnit.json?.id, email: `over-${suffix}@example.com` });
    expect(blocked.status).toBe(429);
    expect(JSON.stringify(blocked.json)).toContain(String(LANDLORD_INVITE_DAILY_CAP));
    expect(JSON.stringify(blocked.json)).toMatch(/24 hours/i);
  });

  it("asks the tenant to confirm when their home address does not match", async () => {
    process.env.LANDLORD_PORTAL = "on";
    const suffix = randomUUID().slice(0, 8);
    const landlord = await openLandlord(`match-${suffix}@example.com`, "Logan Owner");
    const tenant = await createNamedUser(`move-${suffix}@example.com`, "Ada Tenant");
    await createUnit(tenant.id, unitInput(`${suffix} Sunset Blvd`, landlord.email));
    const property = await api(landlord.id, "POST", "landlord/properties", {
      street: `${suffix} Echo Park Ave`,
      city: "Los Angeles",
      region: "CA",
      postalCode: "90026",
    });
    const landlordUnit = await api(landlord.id, "POST", "landlord/units", { propertyId: property.json?.id, unitNumber: "4" });
    const created = await api(landlord.id, "POST", "landlord/invites", { landlordUnitId: landlordUnit.json?.id, email: tenant.email });
    expect(created.status).toBe(200);
    const token = inviteToken(created.json?.link);
    const ask = await api(tenant.id, "POST", "landlord-invite/accept", { token });
    expect(ask.status).toBe(409);
    expect(JSON.stringify(ask.json)).toMatch(/do not match|does not match|Confirm/i);
    const accepted = await api(tenant.id, "POST", "landlord-invite/accept", { token, confirmAddress: true });
    expect(accepted.status).toBe(200);
    expect(accepted.json?.unitId).not.toBeUndefined();
    const members = await getSql()`select user_id from unit_members where unit_id = ${String(accepted.json?.unitId)}`;
    expect(members.map((row) => String(row.user_id))).toEqual([tenant.id]);
    const landlordMember = await queryAs(landlord.id, "select public.is_unit_member($1) as member", [accepted.json?.unitId]);
    expect(landlordMember[0].member).toBe(false);
  });

  it("publishes a service record only after 3 repairs across 2 tenancies, and ending a link keeps the counts", async () => {
    process.env.LANDLORD_PORTAL = "on";
    const suffix = randomUUID().slice(0, 8);
    const landlord = await openLandlord(`record-${suffix}@example.com`, "Logan Owner");
    const early = await api(landlord.id, "GET", "landlord/record");
    expect(early.status).toBe(200);
    expect(early.json?.message).toBe(NOT_ENOUGH_HISTORY);
    expect(early.json?.publicReady).toBe(false);
    const hidden = await api(landlord.id, "GET", `landlord/record/${landlord.id}`);
    expect(hidden.status).toBe(200);
    expect(hidden.json).toEqual({ publicReady: false, message: NOT_ENOUGH_HISTORY });
    const missing = await api(landlord.id, "GET", "landlord/record/11111111-1111-4111-8111-111111111111");
    expect(missing.status).toBe(404);
    expect(JSON.stringify(missing.json)).toMatch(/not found/i);
    const badId = await api(landlord.id, "GET", "landlord/record/not-an-id");
    expect(badId.status).toBe(400);
    expect(JSON.stringify(badId.json)).toMatch(/not valid/i);

    const first = await linkedHome(landlord.id, suffix, "Oak", `oak-${suffix}@example.com`);
    const second = await linkedHome(landlord.id, suffix, "Pine", `pine-${suffix}@example.com`);
    const opted = await linkedHome(landlord.id, suffix, "Elm", `elm-${suffix}@example.com`);
    await repair(first.tenant.id, first.home.id, "2026-06-01T00:00:00.000Z", 1000, true);
    await repair(first.tenant.id, first.home.id, "2026-06-02T00:00:00.000Z", 3000, false);
    await repair(second.tenant.id, second.home.id, "2026-06-03T00:00:00.000Z", 2000, false);
    await repair(opted.tenant.id, opted.home.id, "2026-06-04T00:00:00.000Z", 9000, true);
    await insertDeadline({
      unitId: first.home.id,
      ruleId: "CA-CC-1950.5",
      kind: "deposit",
      anchorDate: "2026-06-01",
      dueDate: "2026-06-22",
      explanation: "Deposit accounting.",
      explanationEs: "Depósito.",
      computation: "2026-06-01 + 21 days",
      sourceId: null,
      status: "done",
      unsure: false,
    });
    await insertDeadline({
      unitId: second.home.id,
      ruleId: "CA-CC-1950.5",
      kind: "deposit",
      anchorDate: "2026-06-03",
      dueDate: "2026-06-24",
      explanation: "Deposit accounting.",
      explanationEs: "Depósito.",
      computation: "2026-06-03 + 21 days",
      sourceId: null,
      status: "open",
      unsure: false,
    });
    const optedOut = await api(opted.tenant.id, "POST", "landlord-links/opt-out", { linkId: opted.linkId });
    expect(optedOut.status).toBe(200);

    const own = await api(landlord.id, "GET", "landlord/record");
    expect(own.status).toBe(200);
    expect(own.json?.publicReady).toBe(true);
    expect(own.json?.repairCount).toBe(3);
    expect(own.json?.tenancyCount).toBe(2);
    expect(own.json?.responseMedianSeconds).toBe(2000);
    expect(own.json?.responseAvgSeconds).toBe(2000);
    expect(own.json?.repairsFixed).toBe(1);
    expect(own.json?.depositReturns).toEqual({ onTime: 1, total: 2 });
    expect(JSON.stringify(own.json)).not.toMatch(/star/i);
    const direct = await getSql()`select repair_count, response_median_seconds from public.landlord_service_record(${landlord.id}::uuid)`;
    expect(Number(direct[0].repair_count)).toBe(3);
    expect(Number(direct[0].response_median_seconds)).toBe(2000);

    const published = await api(landlord.id, "GET", `landlord/record/${landlord.id}`);
    expect(published.status).toBe(200);
    expect(published.json?.repairCount).toBe(3);
    expect(JSON.stringify(published.json)).not.toContain(first.tenant.email);
    expect(JSON.stringify(published.json)).not.toContain(first.street);

    const before = await getSql()`select count(*)::int as n from landlord_links where landlord_user_id = ${landlord.id}`;
    const ended = await api(landlord.id, "POST", "landlord-links/end", { linkId: first.linkId });
    expect(ended.status).toBe(200);
    expect(ended.json?.status).toBe("ended");
    expect(ended.json?.endedAt).toBeTruthy();
    const after = await getSql()`select count(*)::int as n from landlord_links where landlord_user_id = ${landlord.id}`;
    expect(after[0].n).toBe(before[0].n);
    const seen = await api(first.tenant.id, "GET", `landlord-invite?token=${encodeURIComponent(first.token)}`);
    expect(seen.json?.status).toBe("ended");
    const still = await api(landlord.id, "GET", "landlord/record");
    expect(still.json?.repairCount).toBe(3);
    expect(still.json?.depositReturns).toEqual({ onTime: 1, total: 2 });
    const membership = await getSql()`select user_id from unit_members where user_id = ${landlord.id}`;
    expect(membership).toHaveLength(0);

    const pending = await api(landlord.id, "POST", "landlord/invites", {
      landlordUnitId: first.landlordUnitId,
      email: `wait-${suffix}@example.com`,
    });
    expect(pending.status).toBe(200);
    const refused = await api(landlord.id, "POST", "landlord-links/end", { linkId: pending.json?.id });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.json)).toMatch(/pending/i);

    await deleteUserAccount(second.tenant.id);
    const kept = await api(landlord.id, "GET", `landlord/record/${landlord.id}`);
    expect(kept.status).toBe(200);
    expect(kept.json?.repairCount).toBe(3);
    expect(kept.json?.tenancyCount).toBe(2);
    const keptText = JSON.stringify(kept.json);
    expect(keptText).not.toContain(second.tenant.email);
    expect(keptText).not.toContain(second.street);
    expect(keptText).not.toContain("Pine");
  });
});

async function linkedHome(landlordId: string, suffix: string, label: string, email: string) {
  const street = `${suffix} ${label} St`;
  const property = await api(landlordId, "POST", "landlord/properties", {
    name: label,
    street,
    city: "Los Angeles",
    region: "CA",
    postalCode: "90026",
  });
  expect(property.status).toBe(200);
  const landlordUnit = await api(landlordId, "POST", "landlord/units", { propertyId: property.json?.id, unitNumber: "2" });
  expect(landlordUnit.status).toBe(200);
  const tenant = await createNamedUser(email, label);
  const home = await createUnit(tenant.id, unitInput(street, `desk-${label}-${suffix}@example.com`));
  const created = await api(landlordId, "POST", "landlord/invites", { landlordUnitId: landlordUnit.json?.id, email: tenant.email });
  expect(created.status).toBe(200);
  const token = inviteToken(created.json?.link);
  const accepted = await api(tenant.id, "POST", "landlord-invite/accept", { token });
  expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
  return { tenant, home, token, linkId: String(accepted.json?.linkId), street, landlordUnitId: String(landlordUnit.json?.id) };
}

async function repair(tenantId: string, unitId: string, at: string, replySeconds: number, fixed: boolean) {
  const entry = await insertLog({
    unitId,
    userId: tenantId,
    type: "repair",
    description: "The sink leaks",
    eventDate: at.slice(0, 10),
    createdAt: at,
  });
  await insertMessage({
    unitId,
    userId: null,
    logEntryId: entry.id,
    direction: "inbound",
    fromEmail: "landlord@example.com",
    toEmail: "tenant@example.com",
    subject: "Reply",
    body: "I will look at the sink.",
    deliveryStatus: "local_only",
    createdAt: new Date(Date.parse(at) + replySeconds * 1000).toISOString(),
  });
  if (fixed) {
    await getSql()`update log_entries set status = 'resolved', resolved_by = 'tenant', resolved_at = ${at}::timestamptz where id = ${entry.id}`;
  }
  return entry;
}
