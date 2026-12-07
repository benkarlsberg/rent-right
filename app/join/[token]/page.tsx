import type { ReactNode } from "react";
import { Logo } from "@/components/logo";
import { JoinForm } from "@/app/join/form";
import { LANDLORD_RECORD_NOTICE } from "@/lib/email";
import { viewLandlordInvite } from "@/lib/landlord-portal";
import { landlordPortalEnabled } from "@/lib/phone-api";

export const dynamic = "force-dynamic";

function Frame({ children }: { children: ReactNode }) {
  return (
    <main id="main" className="mx-auto max-w-lg px-4 py-10">
      <Logo />
      <h1 className="mt-4 text-4xl">Join this home</h1>
      {children}
    </main>
  );
}

async function loadInvite(token: string) {
  try {
    return { invite: await viewLandlordInvite(decodeURIComponent(token)) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "This invite could not be opened.";
    return { error: message };
  }
}

export default async function JoinPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!landlordPortalEnabled()) {
    return (
      <Frame>
        <p className="note-clay mt-4" role="alert">The landlord portal is off. Set LANDLORD_PORTAL=on and restart the server.</p>
      </Frame>
    );
  }
  const loaded = await loadInvite(token);
  if ("error" in loaded) {
    return (
      <Frame>
        <p className="note-clay mt-4" role="alert">{loaded.error}</p>
      </Frame>
    );
  }
  const invite = loaded.invite;
  const closed = invite.status !== "pending";
  return (
    <Frame>
      <p className="mt-2">{invite.landlordName} invited {invite.invitedEmail} to {invite.address}.</p>
      <p className="note-gold mt-4">{LANDLORD_RECORD_NOTICE}</p>
      <p className="mt-3 text-sm"><a className="underline" href="#opt-out">Opt out of the service record</a></p>
      {closed ? <p className="note-clay mt-4" role="status">This invite is {invite.status}{invite.expired ? ` and expired on ${invite.expiresAt.slice(0, 10)}` : ""}.</p> : null}
      {closed ? <div id="opt-out" className="mt-4 text-sm">The opt-out is available after you accept an open invite.</div> : <JoinForm token={decodeURIComponent(token)} email={invite.invitedEmail} status={invite.status} />}
    </Frame>
  );
}
