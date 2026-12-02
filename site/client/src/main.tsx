import { hydrateRoot } from "react-dom/client";
import App from "./App";
import "./index.css";
import "./styles/cassidys.css";
import "./styles/home-carousel.css";

hydrateRoot(document.getElementById("root")!, <App />);
