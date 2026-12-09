# Federation deployment with ACM

Export and import services across an Istio multi-cluster mesh by creating a single
`ServiceEntry` on the ACM hub. No per-cluster configuration, no stub services.

## The problem

OpenShift Service Mesh 2 had `ServiceMeshPeer`, `ExportedServiceSet` and `ImportedServiceSet`.
Service Mesh 3 dropped them. The replacement — documented in the
[federation-to-multi-cluster migration guide](https://github.com/openshift-service-mesh/sail-operator/blob/main/docs/ossm/ossm2-migration/federation/README.md)
— is *manual service discovery*: plain `Gateway`, `ServiceEntry` and `WorkloadEntry` resources,
written by hand on every cluster.

That buys real improvements. There is no mTLS termination at a federation gateway, so client
identity survives end to end and `AuthorizationPolicy` works properly. Clusters no longer have
to mirror each other's namespaces and service names. But the cost is arithmetic:

| | Per exported service | Per cluster pair |
|---|---|---|
| Exported hostname on the source gateway | 1 | — |
| `ServiceEntry` on every importing cluster | n - 1 | — |
| `istio-remote` `Gateway` + `WorkloadEntry` | — | n * (n - 1) |

Importing one service into a 10-cluster fleet means editing nine clusters. Adding the eleventh
cluster means creating ten remote gateways on it and one on each of the ten existing clusters —
and every one of those needs the peer's east-west gateway address, which nobody knows until the
load balancer is provisioned.

### What it takes without ACM

The object count is only half of it. The other half is that the steps are strictly ordered, they
span clusters, and one of them runs on your laptop:

```mermaid
%% diagram: manual-flow
flowchart TD
    subgraph S1["Step 1 · install the mesh — on every cluster (x n)"]
        direction LR
        A1["OSSM operator"] --> A2["istio-system namespace\nnetwork label"]
        A2 --> A3["cacerts Secret\nsame root CA everywhere"]
        A3 --> A4["IstioCNI"]
        A4 --> A5["Istio CR\nnetwork, DNS capture"]
    end

    subgraph S2["Step 2 · east-west gateway — on every cluster (x n)"]
        direction LR
        B1["Gateway :15443\nauto-passthrough"] --> B2["LoadBalancer\nassigns an address"]
    end

    GATE{{"Wait for every cluster\nno cluster can be wired to a peer\nuntil that peer has an address"}}

    C1["Step 3 · read each address out, by hand (x n)\nkubectl get svc eastwestgateway-istio -o jsonpath=..."]

    subgraph S4["Step 4 · wire every cluster to every peer (x n(n-1))"]
        direction LR
        D1["istio-remote Gateway\npeer address pasted in"] --> D2["WorkloadEntry\nnetwork: network-peer"]
    end

    E1["Step 5 · export, on the owning cluster (x services)\nIstio Gateway cross-network-exports — add the hostname"]

    F1["Step 6 · import, on every consumer (x services x n-1)\nServiceEntry — hosts, ports, STATIC,\nspiffe:// identity, workloadSelector"]

    CHURN["And it never settles\naddress changes: redo step 4 on n-1 clusters\ncluster joins: 2(n-1) new objects, then re-import\ncluster leaves: delete those, and every ServiceEntry naming it"]

    A5 --> B1
    B2 --> GATE
    GATE --> C1
    C1 -. "copy and paste — nothing validates it" .-> D1
    D2 --> E1
    E1 --> F1
    D2 -. "labels must match exactly" .-> F1
    F1 --> CHURN
    CHURN -. "start again at step 3" .-> C1
```

Three things in that flow are what the policies exist to remove.

**The gate.** Nothing cross-cluster can be configured until every cluster's load balancer has an
address, so the fleet has to be built in two passes with a synchronisation point between them.
`gateway-address` and `remote-networks` turn that into an event: a cluster publishes its address
when it has one, and every peer is reconfigured when it arrives.

**The hop through your laptop.** Step 3 has no Kubernetes representation at all — an address is
read out of one cluster and pasted into n−1 others. It is unvalidated, it goes stale silently
when a load balancer is reprovisioned, and it is the only step that cannot be put in Git.

**The label handshake.** A `ServiceEntry` written in step 6 is inert unless its `workloadSelector`
matches labels written in step 4, on a different cluster, possibly by a different person. Nothing
reports the mismatch; the service simply has no endpoints.

**This runbook reduces it to one object per service.** You create a `ServiceEntry` on the hub,
label it with the cluster that owns the service, and point it at a `Placement` naming the
clusters that should see it. ACM Governance policies derive everything else and keep it correct
as clusters join and leave.

> This is a sibling of [Multi-primary deployment automation with ACM](/runbooks/istio-multicluster-acm/),
> which automates the *automatic* discovery model. Read "Which model do I want?" below before
> picking one — they are not combinable for the same hostname.

## Which model do I want?

| | Multi-primary (automatic discovery) | Federation (this runbook) |
|---|---|---|
| Cross-cluster registry | Every istiod reads every other cluster's API via a remote secret | No cross-cluster API access at all |
| Credentials to distribute | `n * (n - 1)` remote secrets, continuously rotated | None |
| Namespace/service layout | A service is visible only where the same namespace and service exist locally | Any layout; the importing cluster needs nothing local |
| Which services cross a boundary | All of them | Only those with a hub `ServiceEntry` |
| Hub must be a managed cluster | Yes (`local-cluster` runs two policies) | No |

The two cannot be mixed **for the same hostname**: if remote secrets are in place, istiod already
has real endpoints for `helloworld.backend.svc.cluster.local`, and a `ServiceEntry` for that host
collides with them. Pick one model per mesh.

Compared with the multi-primary runbook, this one drops the `managed-service-account` and
`remote-secrets` policies, and with them the `local-cluster` Placement, the `hub-policy-set`
PolicySet and its PlacementBinding. Everything here runs on managed clusters.

## Architecture

```mermaid
%% diagram: architecture
graph TD
    Hub["ACM Hub Cluster\nServiceEntry CRD only, no istiod"]

    subgraph Catalogue
        SE["ServiceEntry\nexport-from: west\nimport-placement: frontend-clusters"]
    end

    subgraph Federation Policies
        EXP["service-export"]
        IMP["service-import"]
        ADDR["gateway-address"]
        NET["remote-networks"]
    end

    subgraph Source Cluster
        GW["Istio Gateway\nAUTO_PASSTHROUGH host list"]
        EWS["east-west gateway"]
    end

    subgraph Importing Clusters
        DSE["derived ServiceEntry\nSTATIC + subjectAltNames"]
        RGW["istio-remote Gateway\n+ WorkloadEntry per peer"]
    end

    Hub --> SE
    SE --> EXP
    SE --> IMP
    EXP -->|hostnames| GW
    IMP -->|derived config| DSE
    EWS -->|LoadBalancer IP| ADDR
    ADDR -->|ClusterClaim| Hub
    Hub --> NET
    NET -->|peer addresses| RGW
    DSE -->|selects| RGW
    RGW -->|mTLS via SNI| EWS
```

The hub holds the catalogue. Four policies translate it:

- **`service-export`** reads every hub `ServiceEntry` labelled `mesh.acm.io/export-from=<cluster>`
  and writes an Istio `Gateway` on that cluster listing exactly those hostnames.
- **`service-import`** reads the same catalogue and, for each entry whose import `Placement`
  selects the cluster being configured, derives a local `ServiceEntry`.
- **`gateway-address`** runs on each cluster, reads its own east-west gateway `Service`, and
  publishes the load balancer IP upward as a `ClusterClaim`.
- **`remote-networks`** reads those claims from `ManagedCluster.status.clusterClaims` and creates
  one `istio-remote` `Gateway` and one `WorkloadEntry` per peer network.

The hub `ServiceEntry` is never copied anywhere. The source cluster gets no `ServiceEntry` at all,
only a hostname on a gateway; importing clusters get a *derived* one with `resolution: STATIC`, a
`workloadSelector` pointing at the peer network's `WorkloadEntry`, and the expected SPIFFE
identity. Export and import need genuinely different Istio objects, which is why a single hub
record that got copied verbatim could not produce both.

### What the hub needs

Only the `ServiceEntry` CRD. There is no istiod on the hub, no Sail operator, and no controller
reconciling the object. The only thing that reads it is the ACM policy propagator's dynamic
watcher, which re-resolves the hub templates whenever the catalogue changes. Consequences worth
knowing up front:

- **Validation is schema-only.** Without istiod there is no validating webhook, so a bad hostname
  or a missing annotation is accepted on `apply` and shows up later as a non-compliant policy.
- **`status` is never populated.** "Did my export land?" is answered by
  `kubectl get policy -n global-mesh-policies`, not by the `ServiceEntry`.
- **Deletes are handled by `pruneObjectBehavior: DeleteIfCreated`,** which every generated policy
  sets. Remove a hub `ServiceEntry` and the derived objects are deleted from the spokes.

## Demo

The sample intentionally does *not* mirror anything: `helloworld` lives in namespace `backend` on
one cluster, `curl` lives in namespace `frontend` on another, and the `frontend` cluster has no
`backend` namespace at all. Under automatic discovery that call could not work.

### Prerequisites

- OpenShift or Kubernetes cluster with ACM hub installed.
- `kubectl` CLI configured to access the ACM hub cluster.
- At least two managed clusters imported into ACM.
- **East-west gateway `Service`s must get a load balancer IP.** The `remote-networks` policy emits
  `type: IPAddress` only. On platforms that hand out DNS names instead of IPs (AWS, for example),
  change `type: IPAddress` to `type: Hostname` in `remote-networks.yaml` and read `.hostname`
  instead of `.ip` in `gateway-address.yaml`.
- (Optional) cert-manager operator on the hub, only if you want it to generate the Istio CA (see
  Step 3). On OpenShift, subscribe to the `openshift-cert-manager-operator` package.

All clusters share one root CA and one trust domain (`cluster.local`), so cross-cluster mTLS
validates without `trustDomainAliases`. Per-mesh trust domains are possible but out of scope here;
see the Caveats section of the upstream migration guide for why they complicate
`AuthorizationPolicy`.

### Step 1: Install the ServiceEntry CRD on the hub

```bash
kubectl apply -f https://raw.githubusercontent.com/istio/istio/release-1.30/manifests/charts/base/files/crd-all.gen.yaml
```

This installs all Istio CRDs. Only `serviceentries.networking.istio.io` is used on the hub;
nothing watches or reconciles them.

### Step 2: Create the policy namespace

```bash
kubectl create namespace global-mesh-policies
```

### Step 3 (Optional): Create CA certificates with cert-manager

Creates a self-signed ClusterIssuer, a root CA Certificate/Issuer, and an intermediate Istio CA
Certificate. The resulting `cacerts` Secret is distributed by the `ca-certificate` policy.

To provide your own CA instead, skip this step and create a `kubernetes.io/tls` Secret named
`cacerts` in `global-mesh-policies` with `tls.crt`, `tls.key` and `ca.crt` keys.

```bash
kubectl apply \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/certificates/clusterissuer-selfsigned.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/certificates/certificate-root-ca.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/certificates/certificate-istio-ca.yaml
```

```bash
kubectl get certificates -n global-mesh-policies
```

### Step 4: Create the Placements

The `ManagedClusterSetBinding` grants `global-mesh-policies` access to the `default`
ManagedClusterSet. `global-mesh-clusters` selects the mesh. `frontend-clusters` is the import
target used by the sample export — import Placements must live in `global-mesh-policies`, next to
the policies that read their decisions.

```bash
kubectl apply -f - <<EOF
apiVersion: cluster.open-cluster-management.io/v1beta2
kind: ManagedClusterSetBinding
metadata:
  name: default
  namespace: global-mesh-policies
spec:
  clusterSet: default
---
apiVersion: cluster.open-cluster-management.io/v1beta1
kind: Placement
metadata:
  name: global-mesh-clusters
  namespace: global-mesh-policies
spec:
  predicates:
    - requiredClusterSelector:
        labelSelector:
          matchLabels:
            meshID: global-mesh
---
apiVersion: cluster.open-cluster-management.io/v1beta1
kind: Placement
metadata:
  name: frontend-clusters
  namespace: global-mesh-policies
spec:
  predicates:
    - requiredClusterSelector:
        labelSelector:
          matchLabels:
            mesh-role: frontend
EOF
```

### Step 5: Grant the hub templates read access

By default, hub cluster templates may only read namespaced objects in the policy's own namespace
plus the one `ManagedCluster` being targeted. The federation policies list every mesh cluster, so
they resolve their templates as a dedicated ServiceAccount instead
(`spec.hubTemplateOptions.serviceAccountName`).

```bash
kubectl apply -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/hub-template-rbac.yaml
```

### Step 6: Apply all policies

```bash
kubectl apply \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/servicemeshoperator.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/ca-certificate.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/cni.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/control-plane.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/east-west-gateway.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/gateway-address.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/remote-networks.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/service-export.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/policies/service-import.yaml
```

This creates nine policies in `global-mesh-policies`:

- **`servicemeshoperator`** — installs the OpenShift Service Mesh 3 operator via OLM.
- **`ca-certificate`** — distributes the Istio CA from the hub as a `cacerts` Secret in `istio-system`.
- **`cni`** — creates the `istio-cni` Namespace and `IstioCNI` resource.
- **`control-plane`** — creates the `istio-system` Namespace and the `Istio` resource, with DNS
  capture and ServiceEntry IP auto-allocation enabled so clients can resolve imported hostnames
  that have no local Service.
- **`east-west-gateway`** — creates the cross-network `Gateway` on port 15443, exporting nothing
  by default.
- **`gateway-address`** — publishes each cluster's east-west gateway IP as a `ClusterClaim`.
- **`remote-networks`** — creates an `istio-remote` `Gateway` and a `WorkloadEntry` per peer network.
- **`service-export`** — lists exported hostnames on the source cluster's east-west gateway.
- **`service-import`** — creates derived `ServiceEntry` objects on importing clusters.

### Step 7: Create the PolicySet

Every policy runs on managed clusters, so there is a single PolicySet bound to a single Placement.

```bash
kubectl apply -f - <<EOF
apiVersion: policy.open-cluster-management.io/v1beta1
kind: PolicySet
metadata:
  name: federation-policy-set
  namespace: global-mesh-policies
spec:
  policies:
    - servicemeshoperator
    - ca-certificate
    - cni
    - control-plane
    - east-west-gateway
    - gateway-address
    - remote-networks
    - service-export
    - service-import
---
apiVersion: policy.open-cluster-management.io/v1
kind: PlacementBinding
metadata:
  name: federation-policy-set
  namespace: global-mesh-policies
placementRef:
  apiGroup: cluster.open-cluster-management.io
  kind: Placement
  name: global-mesh-clusters
subjects:
  - apiGroup: policy.open-cluster-management.io
    kind: PolicySet
    name: federation-policy-set
EOF
```

### Step 8: Label managed clusters

`meshID` joins a cluster to the mesh. `mesh-role` decides which side of the demo it runs.

```bash
kubectl label managedcluster <cluster-1-name> meshID=global-mesh mesh-role=frontend
kubectl label managedcluster <cluster-2-name> meshID=global-mesh mesh-role=backend
```

Wait for the mesh to come up, then confirm that both clusters published a gateway address. This is
the hub learning each peer's east-west gateway IP, and nothing cross-cluster works until it
happens:

```bash
kubectl get managedclusters -l meshID=global-mesh \
  -o custom-columns='CLUSTER:.metadata.name,EW-GATEWAY:.status.clusterClaims[?(@.name=="eastwest-gateway.istio.io")].value'
```

```bash
kubectl get policy -n global-mesh-policies
```

All nine should be `Compliant`. At this point every cluster can reach every other cluster's
east-west gateway, and nothing is exported yet.

### Verification with sample applications

### Step 9: Create the sample-policies namespace

```bash
kubectl create namespace sample-policies
```

### Step 10: Create the application Placements

```bash
kubectl apply -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/applications/placement.yaml
```

### Step 11: Deploy the applications

`backend` creates the `backend` namespace, a `helloworld` ServiceAccount, Service and Deployment on
backend clusters. `frontend` creates the `frontend` namespace and a `curl` client on frontend
clusters. Neither namespace exists on the other cluster.

```bash
kubectl apply \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/applications/backend.yaml \
  -f https://raw.githubusercontent.com/jewertow/jewertow.github.io/refs/heads/federation/runbooks/federation/applications/frontend.yaml
```

```bash
kubectl get policy -n sample-policies
```

### Step 12: Confirm the call fails

Before exporting anything, the client cannot reach the service. Against the **frontend** cluster:

```bash
export KUBECONFIG=<path-to-frontend-cluster-kubeconfig>
kubectl exec -n frontend deploy/curl -c curl -- \
  curl -sS -m 5 helloworld.backend.svc.cluster.local:5000/hello
```

This should fail to resolve or connect. Nothing on this cluster knows that hostname.

### Step 13: Export the service

Back on the hub. Substitute the name of the ManagedCluster running `helloworld`:

```bash
export BACKEND_CLUSTER=<cluster-2-name>
kubectl apply -f - <<EOF
apiVersion: networking.istio.io/v1
kind: ServiceEntry
metadata:
  name: helloworld-backend
  namespace: global-mesh-policies
  labels:
    mesh.acm.io/export-from: ${BACKEND_CLUSTER}
  annotations:
    mesh.acm.io/import-placement: frontend-clusters
    mesh.acm.io/source-namespace: backend
    mesh.acm.io/service-account: helloworld
spec:
  hosts:
    - helloworld.backend.svc.cluster.local
  location: MESH_INTERNAL
  resolution: STATIC
  ports:
    - number: 5000
      name: http
      protocol: HTTP
EOF
```

That is the entire export. A reference copy lives in
[`runbooks/federation/exports/helloworld.yaml`](https://github.com/jewertow/jewertow.github.io/blob/main/runbooks/federation/exports/helloworld.yaml).

### Step 14: Verify the generated configuration

On the **backend** cluster, the hostname is now advertised on the east-west gateway:

```bash
kubectl get gateway.networking.istio.io cross-network-exports -n istio-system \
  -o jsonpath='{.spec.servers[0].hosts}'
```

On the **frontend** cluster, a derived `ServiceEntry` appeared without anyone touching the cluster:

```bash
kubectl get serviceentry helloworld-backend -n istio-system -o yaml
```

Note what the policy added that the hub object did not have: the `workloadSelector` pointing at
the `istio-remote-<backend-cluster>` `WorkloadEntry`, and `subjectAltNames` carrying the expected
SPIFFE identity of the server.

### Step 15: Verify connectivity

From the **frontend** cluster:

```bash
kubectl exec -n frontend deploy/curl -c curl -- \
  curl -sS helloworld.backend.svc.cluster.local:5000/hello
```

You should get a reply from `helloworld-v1`, over end-to-end mTLS, from a cluster that has no
`backend` namespace.

## Cleanup

Every `ConfigurationPolicy` in this set sets `pruneObjectBehavior: DeleteIfCreated`, so removing a
policy removes what it created on the managed clusters. No per-cluster cleanup commands are
needed for anything the policies installed.

Three properties of that behaviour are worth knowing before you rely on it:

- **`DeleteIfCreated` only deletes objects the policy itself created**, matched by UID. A
  pre-existing `istio-system` namespace is never touched. One that the `control-plane` policy
  *did* create is deleted — together with everything else living in it. Check before pulling the
  trigger on a shared cluster.
- **Child objects are deleted in Kind-alphabetical order**, not in the order they appear in the
  policy. `Istio` sorts before `Namespace`, and `IstioCNI` before `Namespace`, so the custom
  resources are always removed before the namespace holding their workloads, giving the operator
  a chance to run its finalizers.
- **The operator and Istio's CRDs are left installed, deliberately.** `OperatorPolicy` has no
  prune behaviour and no deletion finalizer, so deleting `servicemeshoperator` removes the policy
  and nothing else. That is what you want: Sail must still be running to process the `Istio` and
  `IstioCNI` finalizers while they are pruned, and leaving it in place means the cluster is ready
  to be rebuilt in another mesh topology without reinstalling anything.

### Removing exported service

```bash
kubectl delete serviceentry helloworld-backend -n global-mesh-policies
```

The hub templates re-resolve, the derived objects drop out of the rendered policies, and
`pruneObjectBehavior: DeleteIfCreated` removes them from the spokes. Within a minute the
`ServiceEntry` is gone from the frontend cluster, and the hostname is gone from the backend cluster's gateway.

### Removing one cluster from the mesh

Dropping the labels de-selects the cluster from the Placement, which deletes its replicated
policies and triggers pruning on that spoke:

```bash
kubectl label managedcluster <cluster-name> meshID- mesh-role-
```

Confirm on the cluster itself that nothing is left behind. Every one of these should report no resources:

```bash
export KUBECONFIG=<path-to-that-cluster-kubeconfig>

# Cluster-scoped: the control planes, and the claim that published this cluster's
# gateway address to the hub. The claim is the one most easily missed — it survives
# deletion of istio-system, because it is not in a namespace.
kubectl get istio,istiocni
kubectl get clusterclaims.cluster.open-cluster-management.io eastwest-gateway.istio.io

# Namespaces created by the cni, control-plane and application policies
kubectl get ns istio-system istio-cni backend frontend

# Everything the policies put inside istio-system. Only relevant if the namespace
# itself survived — it is left alone when it pre-dated the control-plane policy.
kubectl get -n istio-system \
  gateways.gateway.networking.k8s.io,gateways.networking.istio.io,serviceentries,workloadentries
kubectl get -n istio-system secret cacerts
```

The east-west gateway's `Deployment` and `Service` are owned by its `Gateway`, so they go when it
does and need no separate check.

What remains is the OSSM operator and the Istio CRDs, which is a clean base for building the
cluster into a different mesh topology. Other clusters notice the departure on their own: the
`ManagedCluster` stops matching `meshID=global-mesh`, so `remote-networks` drops its
`istio-remote` Gateway and `WorkloadEntry`, and any service it exported disappears from the
catalogue's reach.

### Tearing down the whole mesh

1. **Withdraw the exports**, so export and import configuration is pruned while the mesh is still
   healthy:

   ```bash
   kubectl delete serviceentry -n global-mesh-policies -l mesh.acm.io/export-from
   ```

2. **Remove the demo applications:**

   ```bash
   kubectl delete namespace sample-policies
   ```

3. **Remove the policies.** This prunes the control planes, gateways, CA secrets and cluster
   claims from all spokes, and leaves the operator installed:

   ```bash
   kubectl delete policyset federation-policy-set -n global-mesh-policies
   kubectl delete policy -n global-mesh-policies \
     servicemeshoperator ca-certificate cni control-plane east-west-gateway \
     gateway-address remote-networks service-export service-import
   ```

   Run the same per-cluster check as above on each mesh cluster to confirm the spokes are clear.

4. **Remove the hub-side objects.** None of these are covered by pruning, which only acts on
   managed clusters:

   ```bash
   kubectl label managedcluster <cluster-name> meshID- mesh-role-
   kubectl delete namespace global-mesh-policies
   kubectl delete clusterrole,clusterrolebinding mesh-federation-hub-templates
   kubectl delete clusterissuer selfsigned
   kubectl delete -f https://raw.githubusercontent.com/istio/istio/release-1.30/manifests/charts/base/files/crd-all.gen.yaml
   ```

   That last command removes the catalogue CRD from the hub only. The spokes keep the operator
   and their Istio CRDs, ready for the next topology.

## Scaling

Adding a cluster to the mesh is still one label. The policies then generate, on that cluster, one
`istio-remote` `Gateway` and one `WorkloadEntry` per existing peer — and on every existing peer,
one more of each pointing back. Exporting a service to the whole fleet stays one hub object no
matter how large the fleet gets.

| Clusters | Remote gateways + workload entries | Objects you write |
|----------|------------------------------------|-------------------|
| 2        | 4                                  | 9 policies + 1 per exported service |
| 3        | 12                                 | 9 policies + 1 per exported service |
| 10       | 180                                | 9 policies + 1 per exported service |

## Limitations

- **One source cluster per exported service.** `mesh.acm.io/export-from` takes a single
  ManagedCluster name. Exporting the same hostname from several clusters, so that importers
  load-balance across networks, is not supported by these policies.
- **`IPAddress` only.** See Prerequisites for the one-line change needed on platforms that give
  load balancers DNS names.
- **No semantic validation of the hub catalogue.** A malformed entry becomes a non-compliant
  policy rather than a rejected `apply`.
- **Hub `ServiceEntry` names must be unique.** The derived object reuses the name in
  `istio-system` on each importing cluster.
- **The hub must not be a mesh member.** If it is, its own istiod would interpret the catalogue as
  real configuration. Swap the hub type for a purpose-built CRD in that case; everything else in
  the design is unchanged.
