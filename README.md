# ResultRush — Elastic, Surge-Protected & Tamper-Evident Cloud Result Portal

![Azure Container Apps](https://img.shields.io/badge/Azure-Container%20Apps-0078D4?logo=microsoftazure&logoColor=white)
![Azure Cosmos DB](https://img.shields.io/badge/Database-Azure%20Cosmos%20DB-0078D4?logo=microsoftazure&logoColor=white)
![Node.js](https://img.shields.io/badge/Runtime-Node.js%20%7C%20Express-339933?logo=node.js&logoColor=white)
![Cryptography](https://img.shields.io/badge/Integrity-Ed25519%20%2B%20SHA--256-blueviolet)
![CI/CD](https://img.shields.io/badge/CI%2FCD-GitHub%20Actions%20%E2%86%92%20ACR-2088FF?logo=githubactions&logoColor=white)

**ResultRush** is a cloud-native examination result publication and verification platform engineered for **SE-315 Cloud Computing (NUST SEECS)**. It resolves the three core failure modes of traditional exam portals—flash-crowd database collapse, post-publication record tampering, and idle server over-provisioning—by combining a FIFO virtual waiting room, KEDA-driven horizontal autoscaling, 1-RU single-partition Cosmos DB point reads, and asymmetric Ed25519 + canonical SHA-256 cryptographic verification.

---

## Live Cloud Deployment (`rg-resultrush` — Poland Central)

| Service / Resource | Role | Live Endpoint / Identifier | Resources |
| :--- | :--- | :--- | :---: |
| **`frontend`** | Student Lookup & Admin Console UI (Nginx) | `https://frontend.redpebble-38172c41.polandcentral.azurecontainerapps.io` | `0.25 vCPU` / `0.5 GiB` |
| **`waiting-room-service`** | FIFO Surge Queue & JWT Admission Gate (`v2`, `50 req/s`) | `https://waiting-room-service.redpebble-38172c41.polandcentral.azurecontainerapps.io` | `0.25 vCPU` / `0.5 GiB` |
| **`lookup-service`** | Autoscale Result Reader & Cryptographic Verifier (1–4 replicas) | `https://lookup-service.redpebble-38172c41.polandcentral.azurecontainerapps.io` | `0.25 vCPU` / `0.5 GiB` |
| **`publish-service`** | Admin Result Publisher, Recheck Versioning & Ed25519 Signer | `https://publish-service.redpebble-38172c41.polandcentral.azurecontainerapps.io` | `0.25 vCPU` / `0.5 GiB` |
| **Azure Cosmos DB** | NoSQL Document Store (`results`, `batches`, `audit` containers) | Database: `resultrush` (Partition Key: `/tenant_id`) | Serverless / 1-RU Reads |
| **Azure Container Registry** | Private Docker Image Registry | `resultrushacr8c224e.azurecr.io` | Basic SKU |

---

## System Architecture & Security Model

1. **Decoupled Microservices:** Administrative writes (`publish-service`), traffic admission pacing (`waiting-room-service`), high-concurrency reads (`lookup-service`), and static web delivery (`frontend`) run as independent containers inside Azure Container Apps (`aca-env-resultrush`).
2. **Virtual Waiting Room & Surge Protection:** Unauthenticated requests sent directly to `lookup-service` are rejected with `HTTP 429 QUEUE_REQUIRED`. Students first join `waiting-room-service` (`POST /queue/join`), receive a sequential queue ticket, and obtain a short-lived HS256 JWT admission pass bound to their `ticketId` and `rollNo`.
3. **1-RU Single-Partition Point Reads:** Candidate documents are stored in Cosmos DB with `id = rollNo` and partition key `/tenant_id`, allowing `lookup-service` to execute deterministic `resultsContainer.item(rollNo, tenant).read()` calls at **1.0 Request Unit (RU)** per lookup.
4. **Zero-Trust Cryptographic Integrity (`VALID` / `SUPERSEDED` / `TAMPERED`):**
   * At publication, `publish-service` hashes canonical result fields (`{ t, roll, exam, status, total, ver }`) with **SHA-256** and signs the digest using an **Ed25519** private key.
   * At lookup time, `lookup-service` recomputes the canonical SHA-256 digest directly from the stored Cosmos DB fields, performs a constant-time hash comparison (`crypto.timingSafeEqual`), and verifies the Ed25519 signature against the board's public key. Any unauthorized database modification immediately flips the verdict to **`TAMPERED`**.

---

## Repository Structure

```text
resultrush/
├── .github/workflows/          # GitHub Actions CI/CD pipeline (build & push to ACR)
├── docs/evidence/
│   ├── cloud/                  # Azure Portal, KEDA metrics, load-test & tamper screenshots
│   ├── load-test-low.json      # Raw telemetry: 10 concurrent users, 30 lookups
│   ├── load-test-normal.json   # Raw telemetry: 50 concurrent users, 150 lookups
│   └── load-test-peak.json     # Raw telemetry: 150 concurrent users, 450 lookups
├── frontend/                   # Static Nginx web portal (Student Lookup + Admin Console)
├── lookup-service/             # Port 3002: JWT guard, 1-RU Cosmos read, SHA-256 + Ed25519 verify
├── publish-service/            # Port 3003: Admin API, Ed25519 signing, v1->v2 recheck, audit chain
├── waiting-room-service/       # Port 3001: FIFO queue coordinator & admission pass issuer
├── scripts/
│   ├── load-test.js            # 3-tier workload generator (low / normal / peak)
│   └── operational-demo.js     # Live v2 health check & Cosmos DB TAMPERED verification
└── package.json                # Root dependencies & automation scripts
```

---

## Quick Start & Verification

### 1. Prerequisites
* **Node.js** v20+ and **npm**
* **Azure CLI (`az`)** (for rolling updates and container diagnostics)
* Environment variables configured in `.env` (`COSMOS_ENDPOINT`, `COSMOS_KEY`, `COSMOS_DATABASE`, `ADMIN_API_KEY`, `ADMISSION_SECRET`)

### 2. Run the 3-Tier Elasticity & Load Benchmark
```bash
npm install

export WAITING_URL="[https://waiting-room-service.redpebble-38172c41.polandcentral.azurecontainerapps.io](https://waiting-room-service.redpebble-38172c41.polandcentral.azurecontainerapps.io)"
export LOOKUP_URL="[https://lookup-service.redpebble-38172c41.polandcentral.azurecontainerapps.io](https://lookup-service.redpebble-38172c41.polandcentral.azurecontainerapps.io)"
export PUBLISH_URL="[https://publish-service.redpebble-38172c41.polandcentral.azurecontainerapps.io](https://publish-service.redpebble-38172c41.polandcentral.azurecontainerapps.io)"

node scripts/load-test.js --scenario low
node scripts/load-test.js --scenario normal
node scripts/load-test.js --scenario peak
```

### 3. Run Live Operational & Cosmos DB Tamper Detection
```bash
node scripts/operational-demo.js \
  --wr-url "$WAITING_URL" \
  --lookup-url "$LOOKUP_URL" \
  --pub-url "$PUBLISH_URL"
```

---

## Experimental Evaluation & Economic Summary

### Workload Elasticity & Autoscaling Benchmarks
| Scenario | Virtual Users | Total Lookups | Success Rate | Avg E2E Latency | P95 E2E Latency | Lookup API Latency | Throughput | Bypass Check |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Low Demand** | 10 | 30 | **100%** | 849.24 ms | 1,544.06 ms | 353.16 ms | 10.02 req/s | `429 QUEUE_REQUIRED` |
| **Normal Demand** | 50 | 150 | **100%** | 947.70 ms | 1,590.60 ms | 426.98 ms | 44.21 req/s | `429 QUEUE_REQUIRED` |
| **Peak Demand** | 150 | 450 | **100%** | 2,032.70 ms | 5,179.82 ms | 1,487.51 ms | 55.43 req/s | `429 QUEUE_REQUIRED` |

* **Horizontal Elasticity:** KEDA scaled `lookup-service` to **2 active replicas** during the 150-user burst while maintaining an average memory footprint of **174.5 MB** and **1.44m CPU cores**.
* **Cloud OPEX Efficiency:** Projected monthly operating cost for a **250,000-student board** (`1,000,000` total requests) is **$8.60/month** (`~$78/year` with off-season scale-to-zero)—a **98.2% cost reduction** compared to always-on static VMs (`$4,320/year`).

---

## Cloud Validation Evidence

| Live Portal (`VALID` Lookup) | KEDA Replica Scale-Out (`2` Replicas) | Live Cosmos DB `TAMPERED` Detection |
| :---: | :---: | :---: |
| ![Live Portal](docs/evidence/cloud/live-portal.png) | ![Autoscaling](docs/evidence/cloud/peak-autoscaling-replicas.png) | ![Tamper Demo](docs/evidence/cloud/operational-demo.png) |

---

## Author

* **Muhammad Abdullah Khalid** — BESE-15B (CMS ID: `509741`), School of Electrical Engineering and Computer Science (SEECS), NUST Islamabad
