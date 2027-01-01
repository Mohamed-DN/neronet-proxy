# Runbook: Incident Response & Threat Containment (EN)

## Severity 1: Compromised Node or Key Leak

### Step 1: Immediate Node Quarantine
Execute via API or administrative console:
`ash
curl -X PATCH http://127.0.0.1:8081/api/nodes/<NODE_ID> \
  -H Authorization: Bearer  \
  -H Content-Type: application/json \
  -d '{status:quarantined}'
`
This triggers an instant Netmap sync revoking the peer key across all running WireGuard interfaces in < 500ms.

### Step 2: Mesh Visibility Severance
If lateral movement is suspected, isolate the target peer from all neighboring peers:
`ash
curl -X POST http://127.0.0.1:8081/api/stats/topology/link \
  -H Authorization: Bearer  \
  -H Content-Type: application/json \
  -d '{sourceNode:<NODE_ID>,targetNode:*,visibility:false}'
`

### Step 3: Forensic Log Extraction
The console and the API show only what the signed-in person may see, without the numbers and fingerprints of the chain. Take
the complete log on the server; the check of the chain is printed beside it
([ADR 0098](../adr/0098-hidden-groups-belong-to-opening-passwords.md)):

```
docker compose exec -T backend node scripts/export-log.js > incident_audit.jsonl
```

The file holds everything, hidden segments included: keep it where only you can.

### Step 4: Revocation & Key Invalidation
Once forensics conclude:
`ash
curl -X DELETE http://127.0.0.1:8081/api/nodes/<NODE_ID> \
  -H Authorization: Bearer 
`
