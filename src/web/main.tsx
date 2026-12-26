import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { forgetOldDrafts } from "./drafts.ts";
import "./index.css";
import { trackListPlace } from "./listPlace.ts";
import { trackHistoryDepth } from "./route.ts";

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1 } },
});

trackHistoryDepth();
trackListPlace();
forgetOldDrafts();

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
