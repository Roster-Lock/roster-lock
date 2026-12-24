import { useGlobalNav } from "./context/GlobalNavContext";
import { menuHint } from "./utils/inputLabels";

// The destinations FullScreenMenu lists - the menu is the only way to
// reach them, so a gamepad's Start button and a mouse click land on the
// exact same screen.
export const NAV_LINKS = [
  { to: "/match-making", label: "Match Making" },
  { to: "/game", label: "Games" },
  { to: "/join-settings", label: "Join Settings" },
  { to: "/game-launcher", label: "Game Launchers" },
  { to: "/preview-roster", label: "Preview Roster" },
  { to: "/controls", label: "Controls" },
  { to: "/game-tokens", label: "Game Tokens" },
  { to: "/connect", label: "Connect" },
];

// A single button rather than a row of links: it doubles as a reminder of
// which key/button opens the menu, swapping its label to match whichever
// input device was used last (and whatever's been rebound on Controls).
export function NavBar() {
  const { inputDevice, keyboardBindings, gamepadBindings, runNavAction } = useGlobalNav();
  return (
    <nav className="nav-bar">
      <button type="button" className="nav-bar-menu-button" onClick={() => runNavAction("menu")}>
        Open Menu ({menuHint(inputDevice, keyboardBindings, gamepadBindings)})
      </button>
    </nav>
  );
}
