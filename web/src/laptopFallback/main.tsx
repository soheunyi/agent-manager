import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { setTransport } from "../api.ts";
import { unsavedIn } from "../research/store.ts";
import { createFallbackClient } from "./client.ts";
import { LaptopFallback } from "./LaptopFallback.tsx";
import "@xyflow/react/dist/style.css";
import "katex/dist/katex.min.css";
import "../fonts.css";
import "../styles.css";
import "../overview/overview.css";
import "../research/research.css";
import "./laptopFallback.css";

// The normal page takes its key from the address. This one does not, and lets none stand there.
if (new URLSearchParams(location.search).has("token")) history.replaceState(null, "", location.pathname);

const client = createFallbackClient(unsavedIn);
setTransport(client.request);
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <LaptopFallback client={client} />
  </StrictMode>,
);
