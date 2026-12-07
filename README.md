# YOmux

**Run as many agents as you want. Stay in charge.**

YOmux is like Google Docs meets Cursor, using the Claude and Codex CLIs you already know. Agents write, you fix the rendered page live, and every browser stays in sync.

Your Claude and Codex agents, terminals, files, and diffs work together in harmony. See the moment an agent needs you. Mermaid, Graphviz, SVG, and LaTeX redraw as you type. Host it on your laptop or a remote server and pick up where you left off from anywhere.

[![License: PolyForm Noncommercial 1.0.0](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)](#license) [![Version 0.12.1](https://img.shields.io/badge/version-0.12.1-2ea44f)](version.yaml) [![Linux and macOS](https://img.shields.io/badge/platform-Linux%20%7C%20macOS-lightgrey)](docs/USAGE.md#requirements) [![19 languages](https://img.shields.io/badge/languages-19-lightgrey)](docs/USAGE.md#daily-use)

[Quickstart](#quickstart) · [Why YOmux](#why-yomux) · [Full guide](docs/USAGE.md)

![YOmux in dark mode with MENU.md open in ViewEdit, showing a spring menu checklist and no agents.](docs/assets/yomux-workspace.svg)

## Quickstart

You need Linux or macOS, `curl`, and tmux 3.2 or newer. One command downloads a prebuilt release, checks its SHA-256, and starts YOmux; no Bazel, Go, or compiler is needed ([Install](docs/USAGE.md#install)).

```bash
curl -fsSL https://raw.githubusercontent.com/keivenchang/yomux/main/install.sh | sh
```

1. The installer asks for your first account (a username and a password), then starts YOmux on port 9998. Without a terminal, the server prints a one-time setup link in its log instead; `yomux logs` shows it ([First launch](docs/USAGE.md#first-launch)).
2. Open https://localhost:9998, accept the self-signed certificate, and log in.
3. Your tmux sessions are already there. The File menu starts a new Claude, Codex, or shell session.

To build from source instead, you need tmux, Git, Bazel 9.2.0, and a C compiler ([full list](docs/USAGE.md#requirements)): clone the repository, then run `make setup` and `./boot.sh 9998`.

Run `~/.local/bin/yomux passwd` to open the account wizard. It asks for an account name, password, and privilege; the name defaults to your server OS login. To supply everything in one command, use `~/.local/bin/yomux passwd <NAME> <PASSWORD> --priv admin|readonly`. A password typed on the command line may remain in shell history, so the hidden prompt or `--password-stdin` is safer. Password hashes are stored in the server's `auth.yaml`.

To add an account, use `~/.local/bin/yomux adduser [<NAME>] [--priv admin|readonly]`. The name defaults to your server OS login, and the privilege defaults to `readonly`; use `--priv admin` to grant administrator access. Password entry is interactive. See [Accounts and roles](docs/USAGE.md#accounts-and-roles) for account administration and compatibility commands.


## Why YOmux

**[Know when an agent needs you](docs/USAGE.md#tabber-panes-and-tabs).** Each tab shows a spinning blue ring while its agent works, a green dot when it is done, and an amber pause with a red ASK badge when it is waiting on you. A notice pops up when one finishes (see above).

**[Edit the page, not the markup](docs/USAGE.md#editors-and-previews).** Type on rendered Markdown and HTML. The source keeps up.

![YOmux starts full width with drinks.md in TextEdit only, then the pointer drags its left edge to make room for Finder; Cmd-Tab steps past YOmux, Safari, and Terminal and rests on Finder, the Finder window rises from the bottom showing Downloads, the pointer clicks Pictures, and then turns on the ViewEdit button so ViewEdit opens beside TextEdit. The Finder window shows tea.png, coffee.png, boba.png, and matcha.png; dragging tea.png into ViewEdit and coffee.png into TextEdit, showing either side works, saves each beside drinks.md under drinks/, adds the picture to the page, and adds the matching image line to TextEdit. Green tea and Iced coffee already have their drink emoji. Then typing Boba milk tea on the page shows up in TextEdit too; the Mac emoji picker opens on frequently used emoji, typing tea in its search shows drink emoji, and clicking bubble tea adds it to both sides. Last, boba.png is dragged in, with a green marker showing where it will land. At the end the Finder window minimizes, and the pointer drags the edge back so YOmux is full width again.](docs/assets/demo-split.svg)

![A Codex prompt reads Generate a tea time image after Tea Time and then add tea related menus to cafe.html; Codex saves tea-time.png and edits cafe.html, its five new green diff lines arrive one after another, the img line flows into the file and a drawn teapot and cup picture appears right after Tea Time, then the four tea lines flow in, and Green tea, Matcha latte, Boba milk tea, and Earl Grey appear one by one under Coffee, highlighted in both the HTML source and the page, shown side by side. Then typing See you soon! on the page adds it inside the paragraph tag in the source.](docs/assets/demo-html.svg)

![In drinks.md, the pointer clicks each empty row in ViewEdit and types Tea, picking お茶 from romaji ocha in the Mac Japanese candidate list, then 24 cups, and Matcha, picking 抹茶 from romaji matcha, then 18 cups; the Markdown source follows every key. Then sweets.html, a price list of sweets with Crème Brûlée, Soufflé au Chocolat, and Schwarzwälder Kirschtorte: the pointer right-clicks the Kirschtorte row, chooses Insert row below, types Éclair, holding E to pick É from the Mac accent picker, and types a \$3 price; the HTML source follows every key.](docs/assets/demo-tables.svg)

**[Preview what agents write](docs/USAGE.md#editors-and-previews).** Images, PDF, Mermaid, LaTeX, Graphviz, Word, PowerPoint, SQLite.

![The pointer drags the divider so the drinks.mmd preview grows from one third to three fifths of the window, showing the Mermaid source in TextEdit; clicking ViewEdit splits it into source and diagram. Then a Claude prompt, typed in the input box at the bottom, asks to add a matcha option for the focused mood, Claude edits the file, its two new lines flow from the terminal into the source and then on into the diagram, and the Mermaid preview redraws with the new Matcha step between Coffee and Tea, highlighted. Last, TextEdit is clicked off, leaving only the diagram.](docs/assets/demo-mermaid.svg)

![In Finder, in the \~/cafe folder, clicking menu.pdf, cafe.png and latte-art.jpg opens each in its own tab, so three tabs sit in one pane. The latte-art.jpg tab is dragged left along the tab bar, a dashed marker shows where it will land, and it drops between menu.pdf and cafe.png. Then the latte-art.jpg tab is dragged to the right edge, where a dashed Right box previews the split, leaving menu.pdf and cafe.png on the left and latte-art.jpg on the right. Next the cafe.png tab is dragged to the bottom half of the latte-art.jpg pane, with a dashed Bottom box previewing it, so latte-art.jpg sits on top and cafe.png below while menu.pdf stays alone on the left. Last, the divider is held, thickening in yellow, and dragged right slowly over a second and a half, so the menu.pdf pane widens and its page grows with it.](docs/assets/demo-finder.svg)

![A LaTeX file about whisking matcha, with a cooling equation for the water temperature T(t) and a mean-strength equation using a sum and fractions; the temperature is changed with two Backspaces and the new digits typed one at a time, from 80 to 70 to 75 to 80 °C. After each change YOmux compiles the current text, saved or not, and the new number flies into the PDF beside it as the page catches up.](docs/assets/demo-tex.svg)

**[See what changed](docs/USAGE.md#finder-differ-and-repo-diff).** Right-click a repo in Finder, pick ΔShow Diff.

![In Finder, right-clicking the cafe repository folder and choosing ΔShow Diff opens a Δcafe tab with the branch, a Dirty working-tree row, and the newest commits; expanding Fix the matcha price shows its message and two changed files under menu/, and choosing menu/drinks.go opens its diff, with the price change from 500 to 550.](docs/assets/demo-repodiff.svg)

**[Find any file](docs/USAGE.md#daily-use).** Index a folder, then Cmd-P.

![In Finder, \~/src/orders-app and \~/src/pos-api are indexed but \~/cafe is not; right-clicking \~/cafe and choosing Include in index indexes it. Quick Open then finds matcha.md and matcha-latte.png in \~/cafe, and typing new cla puts the new Claude command first, above files that only partly match.](docs/assets/demo-search.svg)

**[See the same session on all of your browsers](docs/USAGE.md#remote-access).** Type in one, and the others follow.

![Two handheld browsers and a desktop browser show the same YOmux session. The desktop shows Finder on the left, Codex/tmux on top with the focus outline and the agent status mark on its tab, and below it menu.md in ViewEdit, visible but not focused, with a Menu heading and an empty Drink and Price table. A prompt typed in one browser, add drink menu, appears in every browser; Codex adds Latte, Matcha, and Cappuccino as table rows, the three rows flow from its output into the desktop menu.md, and they appear there top to bottom. Right after, a finger taps the menu.md tab: both handhelds show menu.md in ViewEdit, and the desktop focus moves to menu.md. The finger types .99 after each of the three prices, every browser updates, and the finger taps Codex/tmux to go back.](docs/assets/demo-devices.svg)

Also: [share tabs by link](docs/USAGE.md#share-a-workspace), [auto-approve safe commands](docs/USAGE.md#the-yo-toggle), and [per-agent token cost](docs/USAGE.md#yostats).


## Learn more

- [Full guide](docs/USAGE.md): requirements, first launch, daily use, sharing, accounts, and agent permissions.
- [Connect from another machine](docs/USAGE.md#remote-access) and [run on several machines](docs/USAGE.md#several-machines-with-one-home-directory).
- [Updates](docs/USAGE.md#updates) and [upgrading from older versions](docs/USAGE.md#upgrading-from-older-versions).
- [YO!Agent](docs/YOAGENT.md), the [UI contract](docs/specs/GUI.md), and the [documentation index](docs/README.md).

## Development

`make dev` installs the Python developer tools (`mypy`, `pillow`, `pytest`, `pytest-timeout`, `pytest-xdist`, `selenium`, and others), and `python3 tools/check.py` runs the full gate. Everything else for contributors is in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md); the documentation index is [docs/README.md](docs/README.md), and AI agent conventions are in [AGENTS.md](AGENTS.md).

## License

YOmux is licensed under PolyForm Noncommercial 1.0.0. Noncommercial use is allowed under that license. Commercial use requires a separate commercial license from Keiven Chang; see [COMMERCIAL.md](docs/legal/COMMERCIAL.md).

Third-party code and generated dependency bundles keep their own notices; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
