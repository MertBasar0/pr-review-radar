import { render } from "preact";
import { App } from "./App.tsx";

const root = document.getElementById("odak-root");
if (root) {
  render(<App />, root);
}
