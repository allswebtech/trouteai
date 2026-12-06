// Check that the shared flow canvas keeps the fitted view React Flow 12 gave it. React Flow 13
// reads a bare number in fitViewOptions.padding as pixels, where 12 read 0.22 as a share of the
// canvas (floor((size - size / 1.22) / 2) pixels on each side). In-process, no server:
//   DATA_DIR=$(mktemp -d) npx tsx --tsconfig tsconfig.json tests/checks/check-w2-flow-fit-padding.mts
import fs from "node:fs";
import { getViewportForBounds } from "@xyflow/system";

let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const source = fs.readFileSync("src/shared/components/flow/FlowCanvas.tsx", "utf8");
const match = source.match(/FIT_VIEW_OPTIONS = \{ padding: ("[^"]+"|[\d.]+),/);
check("the canvas names its fit padding", !!match, match?.[1] ?? "not found");
const padding: string | number = match
  ? match[1].startsWith('"')
    ? match[1].slice(1, -1)
    : Number(match[1])
  : 0;

// The pixels React Flow 12 kept free on each side for the padding 0.22.
const legacyPixels = (size: number) => Math.floor((size - size / 1.22) * 0.5);

// Canvas sizes from a phone to a wide screen, and graph bounds like the two graphs draw.
const sizes: Array<[number, number]> = [];
for (let w = 240; w <= 2600; w += 7) sizes.push([w, Math.round(w * 0.62)]);
sizes.push([1280, 420], [345, 300], [968, 614], [393, 300], [1, 1]);
const boundsList = [
  { x: -78, y: -360, width: 156, height: 720 },
  { x: 0, y: 0, width: 1428, height: 60 },
  { x: -500, y: -300, width: 1000, height: 600 },
];

let differences = 0;
let firstDifference = "";
for (const [w, h] of sizes) {
  for (const bounds of boundsList) {
    const now = getViewportForBounds(bounds, w, h, 0.08, 2, padding);
    const before = getViewportForBounds(bounds, w, h, 0.08, 2, {
      x: `${legacyPixels(w)}px`,
      y: `${legacyPixels(h)}px`,
    });
    if (now.x !== before.x || now.y !== before.y || now.zoom !== before.zoom) {
      differences++;
      if (!firstDifference)
        firstDifference = `${w}x${h}: ${JSON.stringify(now)} vs ${JSON.stringify(before)}`;
    }
  }
}
check(
  "the fitted view equals the one React Flow 12 gave, at every size",
  differences === 0,
  differences
    ? `${differences} differ, first ${firstDifference}`
    : `${sizes.length * boundsList.length} cases`
);

// Control: the old bare number now means 0 pixels, so it would fit the graph edge to edge.
const bare = getViewportForBounds(boundsList[0], 1280, 420, 0.08, 2, 0.22);
const kept = getViewportForBounds(boundsList[0], 1280, 420, 0.08, 2, {
  x: `${legacyPixels(1280)}px`,
  y: `${legacyPixels(420)}px`,
});
check(
  "control: a bare 0.22 gives a different view now",
  bare.zoom !== kept.zoom,
  `${bare.zoom} vs ${kept.zoom}`
);

// The fit button of the controls: React Flow 12 used its default padding 0.1 there.
const legacyButtonPixels = (size: number) => Math.floor((size - size / 1.1) * 0.5);
const buttonMatch = source.match(/CONTROLS_FIT_VIEW_OPTIONS = \{ padding: "([^"]+)" \}/);
const usesButtonOptions = /<Controls[^>]*fitViewOptions=\{CONTROLS_FIT_VIEW_OPTIONS\}/.test(source);
check(
  "the fit button gets its own padding",
  !!buttonMatch && usesButtonOptions,
  buttonMatch?.[1] ?? "not found"
);
let buttonDifferences = 0;
let firstButtonDifference = "";
for (const [w, h] of sizes) {
  for (const bounds of boundsList) {
    const now = getViewportForBounds(
      bounds,
      w,
      h,
      0.08,
      2,
      buttonMatch && usesButtonOptions ? (buttonMatch[1] as `${number}%`) : "5%"
    );
    const before = getViewportForBounds(bounds, w, h, 0.08, 2, {
      x: `${legacyButtonPixels(w)}px`,
      y: `${legacyButtonPixels(h)}px`,
    });
    if (now.x !== before.x || now.y !== before.y || now.zoom !== before.zoom) {
      buttonDifferences++;
      if (!firstButtonDifference)
        firstButtonDifference = `${w}x${h}: ${now.zoom} vs ${before.zoom}`;
    }
  }
}
check(
  "the fit button fits the graph as React Flow 12 did, at every size",
  buttonDifferences === 0,
  buttonDifferences
    ? `${buttonDifferences} differ, first ${firstButtonDifference}`
    : `${sizes.length * boundsList.length} cases`
);

check(
  "the canvas keeps the light colour mode React Flow 12 used",
  /forceColorMode="light"/.test(source)
);

process.exit(failed ? 1 : 0);
