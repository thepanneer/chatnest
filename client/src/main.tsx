import "@fontsource/outfit/400.css";
import "@fontsource/outfit/500.css";
import "@fontsource/outfit/600.css";
import "@fontsource/outfit/700.css";
import "@fontsource/fraunces/600.css";
import { createRoot } from "react-dom/client";
import { App } from "./ui";
import { ChatProvider } from "./store";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <ChatProvider>
    <App />
  </ChatProvider>,
);
