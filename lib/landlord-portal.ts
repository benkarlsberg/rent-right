import { randomUUID } from "crypto";
import { formatAddressPlain } from "@/lib/address-format";
import { hashToken, randomToken } from "@/lib/crypto";
import { createUnit, updateUser, type UnitInput, type User } from "@/lib/db";
import { LANDLORD_RECORD_NOTICE, landlordInviteLetter, sendLandlordInvite } from "@/lib/email";
import { emailValue } from "@/lib/forms";
import { storedHome } from "@/lib/home-place";
import { all, one, run, withActor } from "@/lib/pg";
import { appUrl } from "@/lib/text";

export const LANDLORD_INVITE_DAILY_CAP = 20;
export const NOT_ENOUGH_HISTORY = "not enough history yet";
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INVITE_DAYS = 14;

export class LandlordRefusal extends Error {
  status: number;
  constructor(message: string, status = 403) {
    super(message);
    this.status = status;
  }
}

export type InviteConfirm = {
  needsConfirm: true;
  error: string;
  invitedAddress: { street: string; unitNumber: string; city: string; region: string; postalCode: string; formatted: string };
  homes: { id: string; street: string; unitNumber: string; city: string; postalCode: string; matches: boolean }[];
  notice: string;
};

type Address = { street: string; unitNumber: string; city: string; region: string; postalCode: string };

type InviteRow = Address & {
  id: string;
  status: string;
  invited_email: string;
  expires_at: string;
  landlord_email: string;
  landlord_name: string;
  record_consent: boolean;
  token_hash: string;
  landlord_user_id: string;
  landlord_unit_id: string;
  unit_id: string | null;
  record_opted_out_at: string | null;
};

function clean(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function keyPart(value: string): string {
  return clean(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function zip5(value: string): string {
  return clean(value).slice(0, 5);
}

function sameAddress(left: Address, right: Address): boolean {
  return keyPart(left.street) === keyPart(right.street)
    && keyPart(left.unitNumber) === keyPart(right.unitNumber)
    && keyPart(left.city) === keyPart(right.city)
    && zip5(left.postalCode) === zip5(right.postalCode)
    && zip5(left.postalCode).length === 5;
}

function addressOf(row: Address): Address {
  return {
    street: row.street,
    unitNumber: row.unitNumber,
    city: row.city,
    region: row.region,
    postalCode: row.postalCode,
  };
}

function formatted(address: Address): string {
  return formatAddressPlain({
    street: address.street,
    unit: address.unitNumber,
    city: address.city,
    region: address.region,
    postalCode: address.postalCode,
  }).replace(/\n/g, ", ");
}

function requireZip(value: string): string {
  const zip = clean(value);
  if (!/^\d{5}(?:-\d{4})?$/.test(zip)) throw new Error("Enter a 5-digit US ZIP.");
  return zip;
}

function joinUrls(token: string) {
  const joinUrl = `${appUrl()}/join/${encodeURIComponent(token)}`;
  return { joinUrl, optOutUrl: `${joinUrl}#opt-out` };
}

function publicInvite(row: InviteRow, token = "") {
  const urls = token ? joinUrls(token) : { joinUrl: "", optOutUrl: "" };
  const expired = row.status === "expired" || (row.status === "pending" && new Date(row.expires_at).getTime() <= Date.now());
  return {
    id: row.id,
    status: expired && row.status === "pending" ? "expired" : row.status,
    invitedEmail: row.invited_email,
    expiresAt: row.expires_at,
    expired,
    landlordName: row.landlord_name || "Your landlord",
    address: formatted(row),
    street: row.street,
    unitNumber: row.unitNumber,
    city: row.city,
    region: row.region,
    postalCode: row.postalCode,
    recordConsent: row.record_consent,
    recordOptedOutAt: row.record_opted_out_at,
    notice: LANDLORD_RECORD_NOTICE,
    joinUrl: urls.joinUrl,
    optOutUrl: urls.optOutUrl,
  };
}

async function loadInvite(token: string): Promise<InviteRow | null> {
  const trimmed = token.trim();
  if (!trimmed) throw new Error("This invite link is missing a token.");
  const row = await withActor(null, () => one<InviteRow>(
    `select links.id::text as id, links.status, links.invited_email, links.expires_at, links.record_consent,
            links.token_hash, links.landlord_user_id::text as landlord_user_id, links.landlord_unit_id::text as landlord_unit_id,
            links.unit_id::text as unit_id, links.record_opted_out_at,
            units.street, units.unit_number as "unitNumber", units.city, units.region, units.postal_code as "postalCode",
            profiles.email as landlord_email, profiles.name as landlord_name
     from landlord_links links
     join landlord_units units on units.id = links.landlord_unit_id
     join profiles on profiles.id = links.landlord_user_id
     where links.token_hash = ?`,
    [hashToken(trimmed)],
  ));
  return row ?? null;
}

function assertTenantEmail(user: User, invite: InviteRow) {
  const signedIn = user.email.trim().toLowerCase();
  const invited = invite.invited_email.trim().toLowerCase();
  const landlord = invite.landlord_email.trim().toLowerCase();
  if (signedIn === landlord) {
    throw new LandlordRefusal("You cannot accept your own landlord invite. This sign-in email is the landlord's email.");
  }
  if (signedIn !== invited) {
    throw new LandlordRefusal(`This invite was sent to ${invited}, and you are signed in as ${signedIn}.`);
  }
}

async function markExpired(invite: InviteRow) {
  await run("update landlord_links set status = 'expired', updated_at = now() where id = ? and status = 'pending'", [invite.id]);
  const when = invite.expires_at.slice(0, 10);
  throw new Error(`This invite expired on ${when}.`);
}

async function listHomes(userId: string): Promise<(Address & { id: string })[]> {
  const rows = await all<Address & { id: string }>(
    `select u.id::text as id, u.street, u.unit_number as "unitNumber", u.city, u.region, u.postal_code as "postalCode"
     from units u
     join unit_members m on m.unit_id = u.id
     where m.user_id = ? and u.archived_at is null
     order by m.created_at asc`,
    [userId],
  );
  return rows;
}

async function createHome(user: User, invite: InviteRow): Promise<string> {
  const home = storedHome({
    street: invite.street,
    city: invite.city,
    postalCode: invite.postalCode,
    region: invite.region,
  });
  const input: UnitInput = {
    street: invite.street,
    unitNumber: invite.unitNumber,
    city: invite.city,
    postalCode: invite.postalCode,
    region: home.region,
    jurisdiction: home.jurisdiction,
    jurisdictionConfirmed: true,
    supported: home.supported,
    rsoStatus: "unsure",
    rstpoTier: "unsure",
    lawChoice: "unsure",
    landlordName: invite.landlord_name || "Landlord",
    landlordEmail: invite.landlord_email,
    landlordPhone: "",
    rentCents: null,
    depositCents: null,
    moveInDate: null,
    leaseEndDate: null,
  };
  const unit = await createUnit(user.id, input);
  return unit.id;
}

function confirmPayload(invite: InviteRow, homes: (Address & { id: string })[], reason: string): InviteConfirm {
  const invited = addressOf(invite);
  return {
    needsConfirm: true,
    error: `${reason} The invite address is ${formatted(invited)}. Confirm that address to add it as a new home, or pick one of your homes.`,
    invitedAddress: { ...invited, formatted: formatted(invited) },
    homes: homes.map((home) => ({
      id: home.id,
      street: home.street,
      unitNumber: home.unitNumber,
      city: home.city,
      postalCode: home.postalCode,
      matches: sameAddress(home, invited),
    })),
    notice: LANDLORD_RECORD_NOTICE,
  };
}

export async function createLandlordAccount(user: User, input: Record<string, unknown>) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name && name !== user.name) await updateUser(user.id, { name });
  const existing = await one<{ user_id: string }>("select user_id from landlord_accounts where user_id = ?", [user.id]);
  if (existing) return { created: false, email: user.email, name: name || user.name };
  await run("insert into landlord_accounts (user_id) values (?)", [user.id]);
  return { created: true, email: user.email, name: name || user.name };
}

export async function listLandlordProperties(userId: string) {
  const properties = await all(
    `select id::text as id, name, street, city, region, postal_code as "postalCode"
     from landlord_properties where landlord_user_id = ? order by created_at asc`,
    [userId],
  );
  return { properties };
}

export async function createLandlordProperty(user: User, input: Record<string, unknown>) {
  const street = clean(typeof input.street === "string" ? input.street : "");
  const city = clean(typeof input.city === "string" ? input.city : "");
  const region = clean(typeof input.region === "string" ? input.region : "") || "CA";
  const postalCode = requireZip(typeof input.postalCode === "string" ? input.postalCode : "");
  const name = clean(typeof input.name === "string" ? input.name : "") || street;
  if (!street) throw new Error("Add the street for this property.");
  if (!city) throw new Error("Add the city for this property.");
  const id = randomUUID();
  await run(
    `insert into landlord_properties (id, landlord_user_id, name, street, city, region, postal_code)
     values (?, ?, ?, ?, ?, ?, ?)`,
    [id, user.id, name, street, city, region, postalCode],
  );
  return { id, name, street, city, region, postalCode };
}

export async function listLandlordUnits(userId: string) {
  const units = await all(
    `select id::text as id, property_id::text as "propertyId", unit_number as "unitNumber", street, city, region, postal_code as "postalCode"
     from landlord_units where landlord_user_id = ? order by created_at asc`,
    [userId],
  );
  return { units };
}

export async function createLandlordUnit(user: User, input: Record<string, unknown>) {
  const propertyId = typeof input.propertyId === "string" ? input.propertyId.trim() : "";
  if (!propertyId) throw new Error("Choose a property before adding a unit.");
  const property = await one<Address & { id: string; name: string }>(
    `select id::text as id, name, street, city, region, postal_code as "postalCode"
     from landlord_properties where id = ? and landlord_user_id = ?`,
    [propertyId, user.id],
  );
  if (!property) throw new LandlordRefusal("That property is not on this landlord account.");
  const unitNumber = clean(typeof input.unitNumber === "string" ? input.unitNumber : "");
  const street = clean(typeof input.street === "string" ? input.street : "") || property.street;
  const city = clean(typeof input.city === "string" ? input.city : "") || property.city;
  const region = clean(typeof input.region === "string" ? input.region : "") || property.region;
  const postalCode = clean(typeof input.postalCode === "string" ? input.postalCode : "") || property.postalCode;
  requireZip(postalCode);
  const id = randomUUID();
  await run(
    `insert into landlord_units (id, property_id, landlord_user_id, unit_number, street, city, region, postal_code)
     values (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, propertyId, user.id, unitNumber, street, city, region, postalCode],
  );
  return { id, propertyId, unitNumber, street, city, region, postalCode };
}

export async function listLandlordInvites(userId: string) {
  const rows = await all<{
    id: string;
    status: string;
    invited_email: string;
    expires_at: string;
    record_consent: boolean;
    record_opted_out_at: string | null;
    unit_id: string | null;
    street: string;
    unitNumber: string;
    city: string;
    region: string;
    postalCode: string;
  }>(
    `select links.id::text as id, links.status, links.invited_email, links.expires_at, links.record_consent,
            links.record_opted_out_at, links.unit_id::text as unit_id,
            units.street, units.unit_number as "unitNumber", units.city, units.region, units.postal_code as "postalCode"
     from landlord_links links
     join landlord_units units on units.id = links.landlord_unit_id
     where links.landlord_user_id = ?
     order by links.created_at desc`,
    [userId],
  );
  return {
    invites: rows.map((row) => ({
      id: row.id,
      status: row.status === "pending" && new Date(row.expires_at).getTime() <= Date.now() ? "expired" : row.status,
      invitedEmail: row.invited_email,
      expiresAt: row.expires_at,
      recordConsent: row.record_consent,
      recordOptedOutAt: row.record_opted_out_at,
      unitId: row.unit_id,
      address: formatted(row),
      notice: LANDLORD_RECORD_NOTICE,
    })),
  };
}

export async function createLandlordInvite(user: User, input: Record<string, unknown>) {
  const landlordUnitId = typeof input.landlordUnitId === "string" ? input.landlordUnitId.trim() : "";
  if (!landlordUnitId) throw new Error("Choose a unit before sending an invite.");
  const email = emailValue(typeof input.email === "string" ? input.email : "");
  if (email === user.email.trim().toLowerCase()) {
    throw new Error("You cannot invite your own sign-in email. The tenant's email has to be different from the landlord's.");
  }
  const unit = await one<{ id: string }>(
    "select id from landlord_units where id = ? and landlord_user_id = ?",
    [landlordUnitId, user.id],
  );
  if (!unit) throw new LandlordRefusal("That unit is not on this landlord account.");
  const recent = await one<{ n: number }>(
    "select count(*)::int as n from landlord_links where landlord_user_id = ? and created_at > now() - interval '24 hours'",
    [user.id],
  );
  if ((recent?.n || 0) >= LANDLORD_INVITE_DAILY_CAP) {
    throw new LandlordRefusal(`This landlord account already sent ${LANDLORD_INVITE_DAILY_CAP} invites in the last 24 hours.`, 429);
  }
  const pending = await one<{ id: string }>(
    "select id from landlord_links where landlord_unit_id = ? and invited_email = ? and status = 'pending' and expires_at > now()",
    [landlordUnitId, email],
  );
  if (pending) throw new Error(`A pending invite for ${email} is already open on this unit.`);
  const token = randomToken();
  const id = randomUUID();
  const expires = new Date(Date.now() + INVITE_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await run(
    `insert into landlord_links (
       id, landlord_user_id, landlord_unit_id, invited_email, token_hash, status, initiated_by, record_consent, expires_at
     ) values (?, ?, ?, ?, ?, 'pending', 'landlord', true, ?)`,
    [id, user.id, landlordUnitId, email, hashToken(token), expires],
  );
  const loaded = await loadInvite(token);
  if (!loaded) throw new Error("The invite was saved but could not be read back.");
  const view = publicInvite(loaded, token);
  const letter = landlordInviteLetter({
    landlordName: view.landlordName,
    address: view.address,
    joinUrl: view.joinUrl,
    optOutUrl: view.optOutUrl,
  });
  const delivery = await sendLandlordInvite(email, letter.subject, letter.text);
  return {
    id,
    status: "pending" as const,
    invitedEmail: email,
    expiresAt: expires,
    link: view.joinUrl,
    optOutUrl: view.optOutUrl,
    sent: delivery.sent,
    emailDetail: delivery.detail,
    notice: LANDLORD_RECORD_NOTICE,
    address: view.address,
  };
}

export async function viewLandlordInvite(token: string) {
  const invite = await loadInvite(token);
  if (!invite) throw new Error("This invite was not found.");
  return publicInvite(invite, token.trim());
}

export async function acceptLandlordInvite(user: User, input: Record<string, unknown>): Promise<InviteConfirm | { status: "active"; linkId: string; unitId: string; recordConsent: boolean; notice: string }> {
  const token = typeof input.token === "string" ? input.token : "";
  const invite = await loadInvite(token);
  if (!invite) throw new Error("This invite was not found.");
  assertTenantEmail(user, invite);
  if (invite.status === "pending" && new Date(invite.expires_at).getTime() <= Date.now()) await markExpired(invite);
  if (invite.status !== "pending") throw new Error(`This invite is ${invite.status} and cannot be accepted.`);
  const homes = await listHomes(user.id);
  const invited = addressOf(invite);
  const requested = typeof input.unitId === "string" ? input.unitId.trim() : "";
  const confirm = input.confirmAddress === true;
  let unitId = "";
  if (requested) {
    const home = homes.find((item) => item.id === requested);
    if (!home) throw new LandlordRefusal("That home is not one of yours.");
    if (!sameAddress(home, invited) && !confirm) return confirmPayload(invite, homes, "That home's address does not match this invite.");
    unitId = home.id;
  } else {
    const matches = homes.filter((home) => sameAddress(home, invited));
    if (matches.length === 1) unitId = matches[0].id;
    else if (matches.length > 1) return confirmPayload(invite, homes, "More than one of your homes matches this invite.");
    else if (homes.length === 0 || confirm) unitId = await createHome(user, invite);
    else return confirmPayload(invite, homes, "None of your homes match this invite.");
  }
  const saved = await run(
    "update landlord_links set status = 'active', unit_id = ?, updated_at = now() where id = ? and status = 'pending'",
    [unitId, invite.id],
  );
  if (!saved.changes) throw new Error("This invite is no longer pending, so it was not accepted.");
  return { status: "active", linkId: invite.id, unitId, recordConsent: true, notice: LANDLORD_RECORD_NOTICE };
}

export async function declineLandlordInvite(user: User, input: Record<string, unknown>) {
  const invite = await loadInvite(typeof input.token === "string" ? input.token : "");
  if (!invite) throw new Error("This invite was not found.");
  assertTenantEmail(user, invite);
  if (invite.status === "pending" && new Date(invite.expires_at).getTime() <= Date.now()) await markExpired(invite);
  if (invite.status !== "pending") throw new Error(`This invite is ${invite.status} and cannot be declined.`);
  const saved = await run(
    "update landlord_links set status = 'declined', updated_at = now() where id = ? and status = 'pending'",
    [invite.id],
  );
  if (!saved.changes) throw new Error("This invite is no longer pending, so it was not declined.");
  return { status: "declined" as const, linkId: invite.id };
}

export async function optOutLandlordLink(user: User, input: Record<string, unknown>) {
  const linkId = typeof input.linkId === "string" ? input.linkId.trim() : "";
  if (!linkId) throw new Error("Choose the landlord link to opt out of.");
  const row = await withActor(null, () => one<{
    id: string;
    status: string;
    invited_email: string;
    landlord_user_id: string;
    record_consent: boolean;
    record_opted_out_at: string | null;
  }>(
    `select id::text as id, status, invited_email, landlord_user_id::text as landlord_user_id, record_consent, record_opted_out_at
     from landlord_links where id = ?`,
    [linkId],
  ));
  if (!row) throw new Error("That landlord link was not found.");
  const signedIn = user.email.trim().toLowerCase();
  if (row.landlord_user_id === user.id) {
    throw new LandlordRefusal("Only the invited tenant can opt out of the service record.");
  }
  if (signedIn !== row.invited_email.trim().toLowerCase()) {
    throw new LandlordRefusal(`This link was sent to ${row.invited_email}, and you are signed in as ${signedIn}.`);
  }
  if (row.status !== "active") throw new Error(`Opt out is only available on an active link. This link is ${row.status}.`);
  if (!row.record_consent) {
    throw new Error("This link is already opted out of the service record.");
  }
  const saved = await run(
    "update landlord_links set record_consent = false, record_opted_out_at = now(), updated_at = now() where id = ? and status = 'active' and record_consent = true",
    [linkId],
  );
  if (!saved.changes) throw new Error("The opt-out was not saved because the link changed.");
  const fresh = await withActor(null, () => one<{ record_opted_out_at: string }>(
    "select record_opted_out_at from landlord_links where id = ?",
    [linkId],
  ));
  return { linkId, recordConsent: false, recordOptedOutAt: fresh?.record_opted_out_at ?? new Date().toISOString() };
}

type ServiceRow = {
  repair_count: number | null;
  tenancy_count: number | null;
  response_count: number | null;
  response_avg_seconds: number | string | null;
  response_median_seconds: number | string | null;
  repairs_fixed: number | null;
  deposit_total: number | null;
  deposit_on_time: number | null;
  public_ready?: boolean;
};

function asNumber(value: number | string | null | undefined): number | null {
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function serviceStats(row: ServiceRow) {
  const depositTotal = asNumber(row.deposit_total) ?? 0;
  return {
    repairCount: asNumber(row.repair_count) ?? 0,
    tenancyCount: asNumber(row.tenancy_count) ?? 0,
    responseCount: asNumber(row.response_count) ?? 0,
    responseAvgSeconds: asNumber(row.response_avg_seconds),
    responseMedianSeconds: asNumber(row.response_median_seconds),
    repairsFixed: asNumber(row.repairs_fixed) ?? 0,
    depositReturns: depositTotal > 0
      ? { onTime: asNumber(row.deposit_on_time) ?? 0, total: depositTotal }
      : null,
  };
}

const RECORD_COLUMNS = `repair_count, tenancy_count, response_count, response_avg_seconds, response_median_seconds,
  repairs_fixed, deposit_total, deposit_on_time`;

export async function ownLandlordRecord(user: User) {
  const row = await one<ServiceRow>(
    `select ${RECORD_COLUMNS} from public.landlord_service_record_own()`,
  );
  if (!row) throw new Error("This landlord record could not be calculated.");
  const stats = serviceStats(row);
  const publicReady = stats.repairCount >= 3 && stats.tenancyCount >= 2;
  return {
    landlordId: user.id,
    publicReady,
    ...(publicReady ? {} : { message: NOT_ENOUGH_HISTORY }),
    ...stats,
  };
}

export async function publicLandlordRecord(id: string) {
  if (!RECORD_ID.test(id)) throw new LandlordRefusal("That landlord record id is not valid.", 400);
  const account = await withActor(null, () => one<{ user_id: string }>(
    "select user_id::text as user_id from landlord_accounts where user_id = ?",
    [id],
  ));
  if (!account) throw new LandlordRefusal("This landlord record was not found.", 404);
  const row = await withActor(null, () => one<ServiceRow>(
    `select public_ready, ${RECORD_COLUMNS} from public.landlord_service_record_public(?)`,
    [id],
  ));
  if (!row || row.public_ready !== true) {
    return { publicReady: false as const, message: NOT_ENOUGH_HISTORY };
  }
  return { publicReady: true as const, ...serviceStats(row) };
}

export async function endLandlordLink(user: User, input: Record<string, unknown>) {
  const linkId = typeof input.linkId === "string" ? input.linkId.trim() : "";
  if (!linkId) throw new Error("Choose the landlord link to end.");
  const row = await one<{ id: string; status: string }>(
    "select id::text as id, status from landlord_links where id = ? and landlord_user_id = ?",
    [linkId, user.id],
  );
  if (!row) throw new LandlordRefusal("That link is not on this landlord account.");
  if (row.status === "ended") throw new Error("This link is already ended.");
  if (row.status !== "active") throw new Error(`Only an active link can be ended. This link is ${row.status}.`);
  const saved = await run(
    "update landlord_links set status = 'ended', ended_at = now(), updated_at = now() where id = ? and landlord_user_id = ? and status = 'active'",
    [linkId, user.id],
  );
  if (!saved.changes) throw new Error("This link was not ended because it is no longer active.");
  const fresh = await one<{ ended_at: string }>("select ended_at from landlord_links where id = ?", [linkId]);
  return { status: "ended" as const, linkId, endedAt: fresh?.ended_at ?? null };
}
