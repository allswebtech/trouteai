import { redirect } from "next/navigation";

// The phone bar's "More" page of older versions: its address still answers.
export default function MorePage() {
  redirect("/home");
}
