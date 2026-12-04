#!/usr/bin/env node
// Makes llms.txt and llms-full.txt at the repository root from the README and the other docs, so
// that the text AI assistants read cannot drift from them. llms.txt is the short map (the product
// in one paragraph, then the important pages with one line each); llms-full.txt is the docs' text
// joined. `--check` says when the two files differ from what this makes.
//
//   node scripts/release/llms-txt.mjs           write both files
//   node scripts/release/llms-txt.mjs --check   exit 1 when a file is not current
//   node scripts/release/llms-txt.mjs --links   also ask every web address of the listing (network)
//   node scripts/release/llms-txt.mjs --jsonld  print the JSON-LD for a product page
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REPO = "https://github.com/allswebtech/trouteai";
const BLOB = `${REPO}/blob/main`;

// The docs joined into llms-full.txt, in this order.
const FULL_DOCS = ["README.md", "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md"];

const read = (root, file) => fs.readFileSync(path.join(root, file), "utf8");

// The text of one "## <title>" part of a markdown file, without its heading.
export function readmePart(markdown, title) {
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line === `## ${title}`);
  if (start < 0) throw new Error(`README has no part "## ${title}"`);
  let end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
  if (end < 0) end = lines.length;
  return lines
    .slice(start + 1, end)
    .join("\n")
    .trim();
}

// GitHub's anchor for a heading.
export function anchorOf(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

// Markdown for a plain-text reader: the HTML of the README's top (logo, badges, picture) goes,
// links to a part of the README become full addresses.
export function plainMarkdown(markdown) {
  return (
    markdown
      .replace(/<picture>[\s\S]*?<\/picture>/g, "")
      // The screenshot table: one line per picture, its caption.
      .replace(/<table>[\s\S]*?<\/table>/g, (table) =>
        [...table.matchAll(/<br><b>(.*?)<\/b>\s*(.*)/g)]
          .map((m) => `- **${m[1]}** ${m[2].trim()}`)
          .join("\n")
      )
      .replace(/<p align="center">\s*(<a [^>]*><img [^>]*><\/a>\s*)+<\/p>/g, "")
      .replace(/<img [^>]*>/g, "")
      .replace(/<p align="center">([\s\S]*?)<\/p>/g, (_, inner) => inner.replace(/^[ \t]+/gm, ""))
      .replace(/<a id="[^"]*"><\/a>/g, "")
      .replace(/<h1[^>]*>(.*?)<\/h1>/g, "# $1")
      .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, "[$2]($1)")
      .replace(/<\/?(p|strong)[^>]*>/g, "")
      .replace(/\]\(#([^)]+)\)/g, `](${REPO}#$1)`)
      .split("\n")
      .map((line) => line.replace(/\s+$/, ""))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

// The question lines of the README's "Questions" part, as { question, answer }.
export function readmeQuestions(markdown) {
  const part = readmePart(markdown, "Questions").replace(/<a id="[^"]*"><\/a>/g, "");
  return part
    .split(/\n\s*\n/)
    .map((block) => block.replace(/\s*\n\s*/g, " ").trim())
    .filter((block) => block.startsWith("**"))
    .map((block) => {
      const m = block.match(/^\*\*(.+?)\*\*\s+([\s\S]+)$/);
      if (!m) throw new Error(`a question without an answer: ${block.slice(0, 60)}`);
      return { question: m[1], answer: m[2] };
    });
}

export function buildLlmsFiles(root = ROOT) {
  const pkg = JSON.parse(read(root, "package.json"));
  const readme = read(root, "README.md");
  const howItWorks = readmePart(readme, "How it works").split("\n\n")[0];
  const about = howItWorks
    .replace(/\*\*Your AI\. Your Models\. Your Rules\.\*\*\s*/, "")
    .replace(/\*\*/g, "")
    .replace(/\s*\n\s*/g, " ");
  const headings = readme
    .split("\n")
    .filter((line) => line.startsWith("## "))
    .map((line) => line.slice(3));
  const part = (title, note) => {
    if (!headings.includes(title)) throw new Error(`README has no part "## ${title}"`);
    return `- [${title}](${REPO}#${anchorOf(title)}): ${note}`;
  };

  const llms = [
    "# TRouteAI",
    "",
    `> ${pkg.description}`,
    "",
    about,
    "",
    `Install: \`npm install -g ${pkg.name}\`, then \`${Object.keys(pkg.bin)[0]}\`. Licence: ${pkg.license}.`,
    "",
    "## Docs",
    "",
    part("Quick start", "install, first start and the first password"),
    part("Install", "Node.js versions, the install command, the commands of `trouteai`"),
    part(
      "Connect your apps",
      "the base URL, the key and the model for Claude Code, Codex CLI and SDKs"
    ),
    part("Host it on a server", "SixPanel and other hosting panels"),
    part("Security defaults", "passwords, API keys, cookies, encryption at rest"),
    part("Questions", "answers to what people ask before installing and in the first hour"),
    part(
      "Facts",
      "install, systems, address, providers, data folder, licence, what it does not do"
    ),
    `- [Changelog](${BLOB}/CHANGELOG.md): what changed in each release`,
    "",
    "## Optional",
    "",
    `- [Contributing](${BLOB}/CONTRIBUTING.md): set-up, layout and checks for a change`,
    `- [Security policy](${BLOB}/SECURITY.md): how to report a security problem`,
    `- [npm package](https://www.npmjs.com/package/${pkg.name}): the published package`,
    `- [Website](${pkg.homepage}): the product page`,
    `- [Full text](${BLOB}/llms-full.txt): the docs above in one file`,
    "",
  ].join("\n");

  const full =
    [
      `# TRouteAI: the docs in one file`,
      "",
      `> ${pkg.description}`,
      "",
      `Made by scripts/release/llms-txt.mjs from ${FULL_DOCS.join(", ")}. Source: ${REPO}`,
      ...FULL_DOCS.map((file) => `\n\n<!-- ${file} -->\n\n${plainMarkdown(read(root, file))}`),
    ].join("\n") + "\n";

  return { "llms.txt": llms, "llms-full.txt": full };
}

// Every web address of the README's first screen, its Questions and Facts, and llms.txt.
export function listingLinks(root = ROOT) {
  const readme = read(root, "README.md");
  const firstScreen = readme.slice(0, readme.indexOf("## How it works"));
  const text = [
    firstScreen,
    readmePart(readme, "Questions"),
    readmePart(readme, "Facts"),
    buildLlmsFiles(root)["llms.txt"],
  ].join("\n");
  const found = new Set();
  for (const m of text.matchAll(/(?:href="|src="|srcset="|\]\(|<)(https?:\/\/[^"\s)>]+)/g)) {
    found.add(m[1]);
  }
  return [...found].filter((url) => !/^https?:\/\/localhost/.test(url));
}

async function askLinks(urls) {
  let bad = 0;
  for (const url of urls) {
    let status = 0;
    try {
      const res = await fetch(url, {
        redirect: "follow",
        headers: { "user-agent": "trouteai-link-check" },
        signal: AbortSignal.timeout(20_000),
      });
      status = res.status;
      await res.body?.cancel();
    } catch (err) {
      status = 0;
      console.log(`  no answer  ${url}  (${err?.cause?.code || err?.name})`);
    }
    // npmjs.com answers scripts with 403 (a bot wall); the registry tells whether the package is there.
    if (status === 403 && url.startsWith("https://www.npmjs.com/package/")) {
      const name = url.slice("https://www.npmjs.com/package/".length);
      const reg = await fetch(`https://registry.npmjs.org/${name}`, {
        signal: AbortSignal.timeout(20_000),
      });
      status = reg.ok ? 200 : reg.status;
      await reg.body?.cancel();
    }
    if (status !== 0) console.log(`  ${status}  ${url}`);
    if (status < 200 || status >= 400) bad++;
  }
  return bad;
}

// JSON-LD for a product page: SoftwareApplication and FAQPage from the package and the README.
export function buildJsonLd(root = ROOT) {
  const pkg = JSON.parse(read(root, "package.json"));
  const plain = (text) =>
    text
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/<(https?:[^>]+)>/g, "$1")
      .replace(/[*`]/g, "");
  return [
    {
      "@context": "https://schema.org",
      "@type": "SoftwareApplication",
      name: "TRouteAI",
      description: pkg.description,
      applicationCategory: "DeveloperApplication",
      operatingSystem: "Windows, macOS, Linux",
      softwareVersion: pkg.version,
      license: "https://opensource.org/licenses/MIT",
      url: pkg.homepage,
      downloadUrl: `https://www.npmjs.com/package/${pkg.name}`,
      sameAs: [REPO, `https://www.npmjs.com/package/${pkg.name}`],
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: readmeQuestions(read(root, "README.md")).map(({ question, answer }) => ({
        "@type": "Question",
        name: question,
        acceptedAnswer: { "@type": "Answer", text: plain(answer) },
      })),
    },
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--jsonld")) {
    console.log(JSON.stringify(buildJsonLd(), null, 2));
    process.exit(0);
  }
  const files = buildLlmsFiles();
  if (process.argv.includes("--check")) {
    const stale = Object.entries(files).filter(([name, text]) => {
      const file = path.join(ROOT, name);
      return !fs.existsSync(file) || fs.readFileSync(file, "utf8") !== text;
    });
    for (const [name] of stale)
      console.error(`${name} is not current: run node scripts/release/llms-txt.mjs`);
    process.exit(stale.length ? 1 : 0);
  }
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(ROOT, name), text);
    console.log(`wrote ${name} (${text.length} characters)`);
  }
  if (process.argv.includes("--links")) {
    const bad = await askLinks(listingLinks());
    if (bad) {
      console.error(`${bad} address(es) did not answer 2xx or 3xx`);
      process.exit(1);
    }
  }
}
