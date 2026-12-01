# Piacérettségi audit — flow-mcp 0.6.0 (2026-11-30)

Az audit kérdése: mi hiányzik ahhoz, hogy a flow-mcp kész termékként menjen ki, ne félkészként.
Források:
- a kód;
- a tesztek;
- a CLAUDE.md fejlesztési napló „nem ellenőrzött” / „nincs megépítve” bejegyzései;
- a csomagolás (`npm pack`);
- az upstream (GTAI-1/flow-mcp, 886 csillag) nyitott issue-i, mert ezek valódi felhasználók panaszai.

Prioritások:
- **P0:** enélkül nem megyünk ki.
- **P1:** az első kiadás előtt erősen ajánlott.
- **P2:** később is ráér.

A ráfordítás becslés: ennyi a munka, ha nem jön közbe Flow-változás.

## Állapot — 2026-12-01

| # | Tétel | Állapot |
|---|---|---|
| 1 | Licenc | **Az npm-publikálás blokkolva van.** Az upstreamnek továbbra sincs külön licence, és a [licenckérés](https://github.com/GTAI-1/flow-mcp/issues/39) nyitott. A GitHub-kiadás a meglévő fork tagjére mutat. |
| 2 | Csomagolás | **Ellenőrizve**: `files` lista (kb. 320 kB), `prepack` és `prepublishOnly`, opcionális Kokoro, rögzített SDK. Az npm-név az npm-publikálás előtt tisztázandó. |
| 3 | Tiszta gépes első futás | **Kész Windowson**: friss klón, `npm ci`, a tesztek, 41 eszköz, Kokoro, ingyenes kép. **WSL Ubuntu**: klón, `npm ci`, a tesztek; a Flow ott a Chrome telepítésére vár. **macOS**: csak a CI. |
| 4 | Projektválasztás | **Kész**: `flow_projects`, `flow_open_project`, `flow_new_project` (élesben kipróbálva). |
| 5 | Agent-first felület | **Minimum kész**: jelzés és „Known limits”. A meghajtáshoz egy olyan fiók kell, amin ez a felület látszik. |
| 6 | A meghajtó tesztjei | **Kész**: ál-Flow fixture, Studio-eszközök és feliratok. Windowson a teljes tesztkészlet lefutott whisper.cpp-vel: 101 sikeres, 0 kihagyott teszt. A három feltárt hibát javítottuk. |
| 7 | Library-gyűjtemények | **Kész**. |
| 8 | Felirat Windowson | **Kész**: whisper.cpp telepítő javítva, felirat végigvíve, a modellek maguktól letöltődnek. |
| 9 | Ellenőrizetlen funkciók | **Kész**: modell-letöltés, Kokoro-átváltás, heartbeat, a Finish fül eszközei, Roll (API). **Kísérleti**: Gemini valódi kulccsal, valódi Flow-hiba egy automatikus futás közben. **A fizetős próbák** (Omni-szabályok, videóreferencia) a felhasználó jóváhagyására várnak. |
| 10 | SDK-verzió | **Kész**: `~2.4.0`. |
| 11 | Dokumentáció | **Kész**: SECURITY.md, „Known limits”, „Experimental”, hibaelhárítás, skillek, környezeti változók. |

---

Az alábbi pontok a 2026-11-30-i eredeti auditot rögzítik. Az aktuális állapot a fenti táblázatban van.

## P0 — blokkolók

### 1. Licenc: jogilag ma nem terjeszthető
- Nincs LICENSE fájl. A `package.json` „ISC” mezője az `npm init` alapértéke volt az upstream első commitjában. Nem tudatos döntés.
- A kód nagyobb része az upstream szerzőé: 79 commit tőle, 27 tőlünk.
- Az upstreamen nyitott a „Could you add a license?” issue (GTAI-1/flow-mcp#39). Vagyis ott sincs rendezve.
- **Teendő:** írásos engedély vagy explicit licenc az upstream szerzőtől. Utána kerülhet be a LICENSE fájl (ISC vagy MIT, mindkét szerzővel).
- **Ráfordítás:** nálunk 15 perc, de az upstream válaszán múlik.

### 2. Csomagolás
- Nincs `files` lista: az `npm pack` 21,7 MB-ot csomagolna, benne a `T800-shot-study/` mappával (nem a miénk), a worktree-kkel és a példavideókkal.
- Nincs `prepublishOnly` lépés, így előfordulhat, hogy build nélküli, régi `dist` megy ki.
- A Kokoro (`kokoro-js`, `@huggingface/transformers`, `onnxruntime-node`) kötelező függőség: kb. 290 MB a 501 MB-os `node_modules`-ból. Ezt az is letölti, aki soha nem narrál. `npx` alatt ez elriasztó, és Linuxon a CUDA-letöltés miatt el is törhet.
- Névütközés: az npm-en a „flow-mcp” név és a `@flow-mcp/cli` összetéveszthető a miénkkel.
- **Teendő:**
  - `files` whitelist;
  - `prepublishOnly: npm run build && npm test`;
  - a Kokoro `optionalDependencies`-be, futás közbeni „telepítsd így” hibaüzenettel;
  - scoped név, például `@arlinamid/flow-mcp`;
  - `npm pack` ellenőrzés.
- **Ráfordítás:** fél nap.

### 3. Tiszta gépes első futás, egyszer sem volt
- Senki nem csinálta végig tiszta gépen: friss clone vagy npm-telepítés, login, első kép.
- Ezen a Windows PC-n is minden „menet közben nőtt”. Itt például ffmpeg az ImageMagick mappájából fut, és a whisper-cli hiányzik.
- **Teendő:** egy-egy ingyenes kép végigvitele tiszta Windows-, Mac- és Linux-gépen (vagy VM-ben), a hibák javítása, a GETTING-STARTED frissítése.
- **Ráfordítás:** 1 nap.

### 4. Flow-projekt választás: nincs
- A `getFlowPage` az első Flow-fület veszi, amit talál. Ha nincs ilyen, a Flow kezdőlapját nyitja meg.
- Nincs eszköz projektek listázására, megnyitására vagy átnevezésére. Ezt az upstreamen külön kérik is (GTAI-1/flow-mcp#20).
- Következmény: a generálás abba a projektbe kerül, amelyik épp nyitva van. Ez a kézzel megnyitott fül is lehet.
- A `flow_new_project` megvan, de élesben egyszer sem futott, és a README sem említi.
- **Teendő:**
  - `flow_projects` (lista);
  - egy `project` paraméter vagy `flow_open_project` eszköz;
  - a `flow_status` mutassa, melyik projektben dolgozunk;
  - a `flow_new_project` éles kipróbálása.
- **Ráfordítás:** 1 nap (élő szelektortérképezéssel).

### 5. Az „agent-first” Flow felület nincs támogatva
- Akinél a Google már ezt a felületet mutatja, annál minden generálás egyértelmű hibaüzenettel leáll. Ilyenkor nincs Agent kapcsoló és nincs `Settings trigger` sem.
- Az upstreamen ez két külön issue (GTAI-1/flow-mcp#24 és GTAI-1/flow-mcp#18): „Every generation fails”.
- Ahogy a Google szélesíti a bevezetést, egyre több felhasználónál lesz a termék használhatatlan.
- **Teendő:**
  - **Minimum:** README „Ismert korlátok” szakasz és az állapot jelzése a `flow_status`-ban.
  - **Rendesen:** a felület feltérképezése és meghajtása. Ehhez kell egy fiók, amelyen ez a felület látszik. Nekünk most nincs ilyen.
- **Ráfordítás:** a minimum 1 óra. A teljes megoldás 1–2 nap, ha van hozzáférés.

---

## P1 — az első kiadás előtt erősen ajánlott

### 6. A Flow-meghajtó lényegében teszteletlen
- A 35 eszközből 9-et hív teszt:
  - assemble, grade, prompt_check, skills, techniques, voices, wait, panel_inbox, panel_reply.
- **26 eszközt egyetlen teszt sem hív.** Ezek mind:
  - generate, agent_images, download, edit, continue, character(\_edit), characters, assets, trash, retry, cancel, status, browser, new_project, presenter, narrate, captions, transcribe, qc, deliver, autocut, broll, music_fit, blocking/storyboard (MCP szinten), deliver.
- A `flow.ts` 2514 sora (generálás, letöltés, csempefelismerés, agent batch) csak statikus szelektor-ellenőrzést kap.
- Pedig a naplóban szereplő drága hibák szinte mind itt voltak: dupla költés, rossz csempe, elveszett letöltés.
- A `captions.ts` (944 sor) és a Studio-eszközök (qc, deliver, autocut, broll, music_fit) sincsenek a tesztkészletben, pedig Flow nélkül tesztelhetők.
- **Teendő:**
  1. Egy „ál-Flow” fixture oldal, a valós DOM másolata: csempék, popover, letöltés-menü. Ezen fusson le a runGeneration, a downloadMedia és a freshMedia.
  2. A Studio-eszközök és a captions tesztjei ffmpeg-gel generált klipeken.
- **Ráfordítás:** 2–3 nap (fixture), illetve 1 nap (Studio-eszközök).

### 7. A saját agent batch-ünk láthatatlanná teszi a képeket
- Az agent batch a képeket egy collectionbe **mozgatja**, és ezzel kiveszi őket az All media nézetből.
- A `flow_assets`, a `flow_download` és az `asset:` hivatkozás viszont csak az All media nézetet látja. Az upstream ugyanezt jelenti a Library-ról (GTAI-1/flow-mcp#26).
- Vagyis egy `flow_agent_images` után a frissen készült képekre nem lehet `asset:`-tal hivatkozni.
- **Teendő:** a Library és a collectionök bejárása az assets/download/reference útvonalon.
- **Ráfordítás:** 1 nap.

### 8. Felirat és átirat Windowson soha nem futott
- A whisper-cli ezen a PC-n nincs telepítve. Feliratot és átiratot ezért Windowson még senki nem készített.
- A kód nem mondja meg, honnan kell beszerezni a whisper-cli-t, csak a README.
- Az `install-ffmpeg.ps1` és az `install-ffmpeg.sh` egyszer sem futott.
- **Teendő:**
  - a whisper.cpp hozzáadása a telepítőszkriptekhez, vagy automatikus letöltése a modellekhez hasonlóan;
  - ENOENT esetén platformfüggő telepítési útmutató;
  - egy felirat végigvitele Windowson.
- **Ráfordítás:** fél nap.

### 9. Ellenőrizetlen funkciók, amelyeket a dokumentáció késznek mutat
A napló maga jelöli ezeket „nem ellenőrzött”-nek:
- Gemini TTS valódi kulccsal;
- a Kokoro átváltása kimerült Gemini-kvótánál;
- a whisper-modell letöltése a Hugging Face-ről ebből a kódból;
- valódi Flow-hiba egy automatikus futás közben, végig;
- a progress-heartbeat élő lassú hívásnál;
- a Finish fül eszközei (grade, autocut, broll, music, deliver) a panelből;
- valódi Roll a panelből;
- az új Omni promptszabályok (ONE CONTINUOUS SHOT, csak az idézett szöveg hangozzon el) fizetős klipen;
- edit és motion videóreferencia fizetős klipen.

**Teendő:**
- Az ingyenes tételeket le kell futtatni: Gemini a felhasználó kulcsával, modell-letöltés, panel Finish fül, felirat.
- A fizetős tételekhez 2–3 rövid, 360p-s Omni klip kell. Ez kb. 10–20 kredit, a felhasználó jóváhagyásával.
- Ami nem fér bele, az a README-ben „kísérleti” jelölést kap.

**Ráfordítás:** 1 nap.

### 10. Az MCP Tasks az SDK belső részeire épül, de a verzió nincs rögzítve
- Az `installTasks` az SDK privát `_requestHandlers`-ét csomagolja be, a függőség mégis `^2.4.0`.
- Egy 2.5-ös SDK csendben eltörheti a task-támogatást.
- **Teendő:** pontos verzió (`2.4.x` / `~2.4.0`), és a tasks teszt figyelmeztessen, ha a belső szerkezet megváltozik. Ez részben már megvan: ha hiányzik a map, a 2025-ös task kikapcsol.
- **Ráfordítás:** 1 óra.

### 11. Dokumentáció
- A README eszköztáblájából hiányzik a `flow_new_project` és a `flow_presenter`.
- A skillek nem említik a `flow_grade`, `flow_music_fit` és `flow_new_project` eszközöket.
- Nincs „Hibaelhárítás / Ismert korlátok” szakasz. Pedig a gyakori esetek ismertek:
  - nincs bejelentkezve;
  - agent-first felület;
  - rights dialog;
  - két flow-mcp folyamat ugyanazon a Chrome-on;
  - 60 s-os klienskorlát.
- Nincs SECURITY.md, holott az upstreamen ilyen kérés is van (GTAI-1/flow-mcp#47).
- A CLAUDE.md több mint 1000 soros fejlesztési napló. Nem dokumentáció, és a csomagba nem kerülhet bele.
- **Ráfordítás:** fél nap.

---

## P2 — ráér

- **Nem meghajtott Flow-funkciók:**
  - Extend;
  - Add to scene / natív Scene Builder (most helyben fűzünk);
  - képek Thinking level beállítása;
  - az agent Video defaults beállításai;
  - Favorite;
  - Create tool;
  - projekt átnevezése;
  - collection Download batch (a csempéről);
  - 4K (Ultra csomag).
- **MCP Tasks push-értesítések** (`notifications/tasks`): a specifikáció szerint opcionális.
- **„Improve prompt (AI)” a Studióban:** részben kiváltja a panel ↔ Claude csatorna.
- **Kódegészség:** `flow.ts` 2514 sor, `core.ts` 1269 sor. A szelektorok már külön vannak, de a meghajtó logika egy fájlban maradt.
- **Telepítési méret:** Kokoro nélkül (lásd 2. pont) a csomag sokkal kisebb lenne.

---

## Ami rendben van (nem kell hozzányúlni)

- A biztonsági javítások kész vannak: Studio-token, Range-kezelés, Downloads-figyelő, projectDir.
- CI 3 operációs rendszeren × Node 22/24, mind zöld. 44 teszt.
- Minden szelektor egy adapterben van, és van hozzá élő ellenőrző parancs (`npm run check:ui`).
- A pénzköltéshez elicitation-jóváhagyás kell, és van dupla költés elleni védelem.
- Nem angol fiókok kezelése (`?hl=en`), headless/visible mód, a rights dialogot soha nem fogadjuk el a felhasználó helyett.
- Az MCP 2026-07-28 és 2025-ös kliensek, Skills, Tasks, mindkettő teszttel.

## Javasolt sorrend

| # | Munka | Ráfordítás |
|---|-------|------------|
| 1 | Licenc tisztázása az upstreammel (párhuzamosan indul, mert várni kell rá) | 15 perc + várakozás |
| 2 | Csomagolás: files, prepublishOnly, opcionális Kokoro, név | fél nap |
| 3 | Projektválasztás + `flow_new_project` élesben | 1 nap |
| 4 | Library/collection bejárása | 1 nap |
| 5 | Agent-first: Ismert korlátok + jelzés (a teljes megoldás, ha lesz fiók) | 1 óra |
| 6 | Windows whisper + telepítőszkriptek + egy felirat | fél nap |
| 7 | Tesztek: Studio-eszközök, captions, majd az ál-Flow fixture | 1 + 2–3 nap |
| 8 | Ellenőrizetlen tételek lefuttatása (az ingyenesek; a fizetősek jóváhagyással) | 1 nap |
| 9 | Dokumentáció, SECURITY.md, az SDK verziójának rögzítése | fél nap |
| 10 | Tiszta gépes első futás 3 operációs rendszeren, a végén | 1 nap |

Összesen kb. **8–10 munkanap**, mire a termék kiadható.
