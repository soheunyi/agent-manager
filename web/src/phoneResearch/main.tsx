// The private research page at /phone/research/ on the Hub. It only reads.

import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../fonts.css";
import "../styles.css";
import "../overview/overview.css";
import "../research/research.css";
import "../hubPhone/hubPhone.css";
import "./phoneResearch.css";
import { PhoneResearch } from "./PhoneResearch.tsx";
import { createReader } from "./reader.ts";

const reader = createReader();
void reader.start();
// The phone keeps a page for days. When it comes back, access may be gone or a newer copy may be there.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void reader.check();
});
// A page that the browser kept whole shows old texts before anyone asked, so it starts again.
window.addEventListener("pageshow", (e) => {
  if (e.persisted) location.reload();
});

function Page() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return <PhoneResearch reader={reader} now={now} />;
}
createRoot(document.getElementById("root")!).render(<StrictMode><Page /></StrictMode>);
