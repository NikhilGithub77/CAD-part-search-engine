# Production CAD Search Engine

Find a part by describing it, not by knowing its number.

An AI-powered visual search layer over our CAD part library. Users type a plain-English description of a part — "black plastic bracket with two mounting holes" — and get back ranked matches with confidence scores, each linked to its part number.

---

## The problem

Part files arrive with a **7-digit part number and nothing else.** No description, no category, no thumbnail.

That makes a part effectively unfindable unless you already know its number:

- Locating a part across shared drives means opening files one at a time to see what they are.
- Identifying a part you're holding — or looking at in a photo — means asking someone who might recognise it.
- Institutional knowledge lives in people's heads. When they're unavailable, the search stops.
- The same part gets re-sourced or re-designed because nobody could confirm it already existed.

The number is a perfect identifier and a useless search term. This project closes that gap.

---

## How it works

**1. Indexing pipeline**

For every part in the library, the pipeline captures a **standardized reference image** — consistent angle, lighting, and framing, so that visual comparison is meaningful rather than incidental. Each image is stored against its part number, building a searchable visual index.

**2. Search**

The front end takes a plain-English query and searches the indexed image library. No part number, no exact keyword match, and no knowledge of internal naming conventions required.

**3. Ranked results**

Matches come back ordered by relevance, each with a **confidence score** so users can judge how much to trust a result rather than being handed a single answer with no context. Every result links to its part number.

---

## Features

| Feature | What it does |
|---|---|
| Natural-language search | Describe a part in plain English instead of needing its number |
| Standardized reference images | Consistent capture conditions make visual matching reliable |
| Ranked results with confidence scores | Users can see how strong each match is |
| Favoriting | Save frequently referenced parts for quick access |
| Tagging and annotation | Add descriptions, categories, and notes — the context missing from the source files |

Tagging is the part that compounds. Every annotation a user adds makes the library more searchable for everyone after them, gradually turning tribal knowledge into a queryable asset.

---

## Status


Early build. Working demo available — see the team channel for the current link.

---

## Getting started

```
# Clone the repo
git clone git@github.com:NikhilGithub77/Jailbreak-AI-Pods_16.git
cd Jailbreak-AI-Pods_16
```

Setup instructions to follow. Document here:

- Prerequisites (runtime versions, any local tooling)
- Install steps
- Required configuration and where it goes
- How to run locally
- How to run the indexing pipeline against a sample set

**Do not commit credentials.** Any API keys, connection strings, or service accounts belong in a local config file that is listed in `.gitignore` — never in the repo. Deleting a secret in a later commit does not remove it from git history.

---

## Repository structure

```
/
├── indexing/     # Reference image capture and indexing pipeline
├── search/       # Query handling and ranking
├── web/          # Front end
└── docs/         # Notes and reference material
```

---

## Roadmap

- [ ] Complete reference image capture across the full part library
- [ ] Improve ranking quality on visually similar parts
- [ ] Bulk tagging so annotation can keep pace with indexing
- [ ] Search by uploaded photo, not just text description
- [ ] Measure hit rate against real lookup requests to prove the thing works

---

## Contributing

Small team, simple rules:

1. Add files rather than editing someone else's in place, unless you've agreed it with them.
2. Give every commit a one-line description of what actually changed.
3. Never commit credentials, customer data, or anything you wouldn't want read aloud.

---

## Team

Nikhil Reddy Kandadi
Henry Avery
Haley Ngo
Nan Gao
Mariam Hassan


