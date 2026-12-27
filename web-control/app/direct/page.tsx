import type { Metadata } from "next";
import { RetiredRoute } from "@/components/RetiredRoute";

export const metadata: Metadata = { title: "Direct retired · Mission" };

export default function RetiredDirect() {
  return <RetiredRoute name="/direct" />;
}
