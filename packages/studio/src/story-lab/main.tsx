import "@fontsource-variable/geist";
import "@fontsource-variable/noto-serif-sc";
import "@fontsource/zcool-xiaowei";
import "@fontsource-variable/jetbrains-mono";
import "../index.css";
import "../styles/novelfork-themes.css";
import "../styles/novelfork-motifs.css";
import "./story-lab.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { StoryLabApp } from "./StoryLabApp";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <StoryLabApp />
  </StrictMode>,
);
