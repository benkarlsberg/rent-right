import type { ReactNode } from "react";
import { Logo } from "@/components/logo";
import { NOT_ENOUGH_HISTORY, publicLandlordRecord } from "@/lib/landlord-portal";
import { landlordPortalEnabled } from "@/lib/phone-api";

export const dynamic = "force-dynamic";

function Frame({ children }: { children: ReactNode }) {
  return (
    <main id="main" className="mx-auto max-w-lg px-4 py-10">
      <Logo />
      <h1 className="mt-4 text-4xl">Service record</h1>
      {children}
    </main>
  );
}

function minutes(seconds: number | null): string {
  if (seconds == null) return "No first response is logged yet.";
  const whole = Math.max(0, Math.round(seconds / 60));
  if (whole < 60) return `${whole} minutes`;
  const hours = Math.round(whole / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

async function loadRecord(id: string) {
  try {
    return { record: await publicLandlordRecord(decodeURIComponent(id)) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "This landlord record could not be opened.";
    return { error: message };
  }
}

export default async function LandlordRecordPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!landlordPortalEnabled()) {
    return (
      <Frame>
        <p className="note-clay mt-4" role="alert">The landlord portal is off. Set LANDLORD_PORTAL=on and restart the server.</p>
      </Frame>
    );
  }
  const loaded = await loadRecord(id);
  if ("error" in loaded) {
    return (
      <Frame>
        <p className="note-clay mt-4" role="alert">{loaded.error}</p>
      </Frame>
    );
  }
  const record = loaded.record;
  if (!record.publicReady) {
    return (
      <Frame>
        <p className="mt-2 text-sm">Counts only. No names and no star rating.</p>
        <p className="note-gold mt-4">{NOT_ENOUGH_HISTORY}</p>
      </Frame>
    );
  }
  return (
    <Frame>
      <p className="mt-2 text-sm">Counts only. No names and no star rating.</p>
      <p className="mt-4">Median first response: {minutes(record.responseMedianSeconds)}</p>
      <p className="mt-2">Average first response: {minutes(record.responseAvgSeconds)}</p>
      <p className="mt-2">Repairs the tenant confirmed fixed: {record.repairsFixed} of {record.repairCount}</p>
      {record.depositReturns ? <p className="mt-2">Deposit returns on time: {record.depositReturns.onTime} of {record.depositReturns.total}</p> : null}
    </Frame>
  );
}
