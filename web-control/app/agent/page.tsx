import type { Metadata } from "next";
import { RetiredRoute } from "@/components/RetiredRoute";

export const metadata: Metadata = { title: "Agent retired · Mission" };

export default function RetiredAgent() {
  return <RetiredRoute name="/agent" />;
}
