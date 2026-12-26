import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Dashboard } from "@/components/dashboard/dashboard";

export const metadata: Metadata = { title: "Wallets | Wally", robots: { index: false } };

export default function AppPage() {
  if (!process.env.WALLY_API_URL) notFound();
  return <Dashboard />;
}
