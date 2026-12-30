// Home Assistant - Home Automation Platform
// Uses shared PostgreSQL database for recorder
// Configuration stored on brink-server local NVMe (local-path)
// Integrates with Authentik for OAuth2/OIDC SSO

import * as k8s from "@pulumi/kubernetes";
import * as authentik from "@pulumi/authentik";
import { activeClusterIssuer } from "../infrastructure/cert-manager";
import * as pulumi from "@pulumi/pulumi";
import {
  onNode,
  BRINK_SERVER,
  publicIngressClass,
} from "../infrastructure/sites";

// Import shared service connection info
import {
  postgresqlHost,
  postgresqlNamespace,
  postgresqlClusterName,
  homeassistantDbPassword,
} from "../databases/postgresql";
import {
  defaultAuthorizationFlow,
  defaultInvalidationFlow,
  oauth2ScopeMappings,
  signingKey,
} from "../auth/authentik-config";
import { adminsGroup } from "../auth/authentik-directory";

// ---------------------------------------------------------------------------
// Authentik OAuth2/OIDC — the "Provider for Home Assistant" provider and its
// application, adopted from UI-created objects via `pulumi import`. Home
// Assistant's own side is configured in its UI (custom OIDC component) with
// the client id and secret from this provider — they are not managed here,
// because HA stores them in its on-disk config, not in stack config. Changing
// the secret in Authentik therefore means re-entering it in the HA UI too.
const homeAssistantOauth2Provider = new authentik.ProviderOauth2(
  "home-assistant-oauth2-provider",
  {
    name: "Provider for Home Assistant",
    clientId: "MvWh57myA9NpAi5SPXUJMmqO00rDz4Z51Esrh2oe",
    authorizationFlow: defaultAuthorizationFlow.id,
    invalidationFlow: defaultInvalidationFlow.id,
    propertyMappings: oauth2ScopeMappings,
    signingKey,
    // ⚠️ Snake_case map keys — see apps/immich.ts.
    allowedRedirectUris: [
      {
        matching_mode: "strict",
        url: "https://home.mvissing.de/auth/oidc/callback",
        redirect_uri_type: "authorization",
      },
    ],
    // Non-default validity — everything else is the provider default.
    accessTokenValidity: "minutes=5",
    refreshTokenThreshold: "hours=1",
  },
);

const homeAssistantApplication = new authentik.Application(
  "home-assistant-application",
  {
    name: "Home Assistant",
    slug: "home-assistant",
    protocolProvider:
      homeAssistantOauth2Provider.providerOauth2Id.apply(Number),
    metaLaunchUrl: "https://home.mvissing.de",
  },
);

// The authorization gate: admins only (the estate pattern).
new authentik.PolicyBinding("home-assistant-group-binding", {
  target: homeAssistantApplication.uuid,
  group: adminsGroup.id,
  order: 0,
});

// Create namespace for Home Assistant
const namespace = new k8s.core.v1.Namespace("homeassistant", {
  metadata: {
    name: "homeassistant",
  },
});

// Create PostgreSQL credentials secret directly in homeassistant namespace
// (Not relying on Reflector due to reliability issues)
const homeassistantDbSecret = new k8s.core.v1.Secret(
  "homeassistant-db-secret",
  {
    metadata: {
      name: "postgres-homeassistant",
      namespace: namespace.metadata.name,
    },
    type: "kubernetes.io/basic-auth",
    stringData: {
      username: "homeassistant",
      password: homeassistantDbPassword,
    },
  },
);

// Declaratively create Home Assistant database using CloudNativePG
const homeassistantDatabase = new k8s.apiextensions.CustomResource(
  "homeassistant-database",
  {
    apiVersion: "postgresql.cnpg.io/v1",
    kind: "Database",
    metadata: {
      name: "homeassistant-db",
      namespace: postgresqlNamespace,
    },
    spec: {
      name: "homeassistant",
      owner: "homeassistant",
      cluster: {
        name: postgresqlClusterName,
      },
    },
  },
);

// Configuration and Matter Server storage — local-path on brink-server.
//
// Both were NFS PVs on maxdata (/tank/k8s/nfs/{homeassistant,matter-server}).
// Home Assistant moved to Brink (8.2) because it runs `hostNetwork: true` for
// mDNS discovery and every smart-home device is now at Brink — at Winkel it
// would be listening on the wrong segment entirely. Serving its config from
// Winkel over the WAN overlay would also put a consumer uplink in the path of
// every state write.
//
// ReadWriteOnce, not ReadWriteMany: local-path cannot do RWX, and Home
// Assistant is a single writer with `strategy: Recreate`.
//
// ⚠️ **Starting empty is deliberate.** The old configuration is NOT restored:
// this instance onboards from scratch, by decision (2026-08-07). The previous
// config still exists on maxdata at /tank/k8s/nfs/homeassistant and is
// deliberately left in place as a fallback — do not delete it until the new
// instance has been running long enough to trust, and note nothing references
// it any more, so nothing will remind you.
//
// Consequence worth planning for rather than discovering: every integration is
// re-added by hand, and any Matter, Thread, Zigbee or Z-Wave device must be
// re-commissioned or re-paired. Devices do not migrate with the config, and a
// device paired to the old instance will not simply appear in this one.
const homeassistantConfigPVC = new k8s.core.v1.PersistentVolumeClaim(
  "homeassistant-config-pvc",
  {
    metadata: {
      name: "homeassistant-config",
      namespace: namespace.metadata.name,
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: "local-path",
      resources: {
        requests: {
          storage: "10Gi",
        },
      },
    },
  },
);

// PVC for Matter Server data
const matterServerDataPVC = new k8s.core.v1.PersistentVolumeClaim(
  "matter-server-data-pvc",
  {
    metadata: {
      name: "matter-server-data",
      namespace: namespace.metadata.name,
    },
    spec: {
      accessModes: ["ReadWriteOnce"],
      storageClassName: "local-path",
      resources: {
        requests: {
          storage: "1Gi",
        },
      },
    },
  },
);

// Home Assistant Deployment
const homeassistantDeployment = new k8s.apps.v1.Deployment(
  "homeassistant",
  {
    metadata: {
      name: "homeassistant",
      namespace: namespace.metadata.name,
      labels: {
        app: "homeassistant",
      },
    },
    spec: {
      replicas: 1,
      strategy: {
        type: "Recreate", // Important: HA can't run multiple instances
      },
      selector: {
        matchLabels: {
          app: "homeassistant",
        },
      },
      template: {
        metadata: {
          labels: {
            app: "homeassistant",
          },
        },
        spec: {
          // Use host network for full mDNS/Bonjour discovery support
          hostNetwork: true,
          dnsPolicy: "ClusterFirstWithHostNet",
          // Pinned to brink-server. hostNetwork means the pod discovers
          // whatever segment its node sits on, and every smart-home device is
          // at Brink — so the node choice *is* the discovery domain, not just
          // a scheduling detail. It also holds the local-path config volume.
          nodeSelector: onNode(BRINK_SERVER),
          containers: [
            {
              name: "homeassistant",
              image: "ghcr.io/home-assistant/home-assistant:2026.12.4",
              // ⚠️ Temporary patch for the iCloud integration; remove it once
              // home-assistant/core#200332 is in the running release.
              //
              // The integration passes `refresh_interval=None`, which turns
              // off pyicloud's Find My keep-alive. Apple drops the idle
              // session between the 30-minute polls, so every poll logs in
              // again until Apple demands 2FA. Here that happened about 8
              // hours after each start, and iCloud then stayed dead until the
              // next restart. 300 s keeps the session alive without locating
              // the devices.
              //
              // Once upstream changes that line, sed matches nothing and this
              // only logs. `exec` because the image's /init (s6) must be PID 1.
              command: [
                "/bin/sh",
                "-c",
                `f=/usr/src/homeassistant/homeassistant/components/icloud/account.py
if grep -q 'refresh_interval=None,' "$f"; then
  sed -i 's/refresh_interval=None,/refresh_interval=300,/' "$f" && echo 'icloud keep-alive patch: applied'
else
  echo 'icloud keep-alive patch: nothing to patch, remove it from apps/homeassistant.ts'
fi
exec /init`,
              ],
              ports: [
                {
                  containerPort: 8123,
                  name: "http",
                  protocol: "TCP",
                },
              ],
              env: [
                {
                  name: "TZ",
                  value: "Europe/Berlin",
                },
              ],
              volumeMounts: [
                {
                  name: "config",
                  mountPath: "/config",
                },
              ],
              resources: {
                requests: {
                  memory: "512Mi",
                  cpu: "500m",
                },
                limits: {
                  memory: "2Gi",
                  cpu: "2000m",
                },
              },
              livenessProbe: {
                httpGet: {
                  path: "/",
                  port: 8123,
                },
                initialDelaySeconds: 60,
                periodSeconds: 30,
                timeoutSeconds: 5,
              },
              readinessProbe: {
                httpGet: {
                  path: "/",
                  port: 8123,
                },
                initialDelaySeconds: 30,
                periodSeconds: 10,
                timeoutSeconds: 5,
              },
            },
          ],
          volumes: [
            {
              name: "config",
              persistentVolumeClaim: {
                claimName: homeassistantConfigPVC.metadata.name,
              },
            },
          ],
        },
      },
    },
  },
  { dependsOn: [homeassistantDatabase, homeassistantConfigPVC] },
);

// Matter Server Deployment
// Provides Matter protocol support for Home Assistant.
//
// This is the matter.js server (matter-js/matterjs-server), the drop-in
// successor of python-matter-server: same WebSocket API on :5580, same
// `--storage-path`. It migrates the Python data files (`chip.json` and
// `<long-number>.json`) once, on its first start against them. The resource
// names deliberately stay `matter-server` so the PVC — and with it the fabric —
// carries over and Home Assistant's integration URL does not change.
//
// ⚠️ Never run both servers on the same data: they would act as the same
// controller on the same fabric. `Recreate` is what guarantees that here.
//
// ⚠️ The matter.js image runs unprivileged as UID 1000, while the Python one
// ran as root, so every existing file in /data is root-owned. local-path is a
// hostPath, so `fsGroup` does not apply — the init container chowns instead.
const matterServerDeployment = new k8s.apps.v1.Deployment(
  "matter-server",
  {
    metadata: {
      name: "matter-server",
      namespace: namespace.metadata.name,
      labels: {
        app: "matter-server",
      },
    },
    spec: {
      replicas: 1,
      strategy: {
        type: "Recreate", // Matter Server should not run multiple instances
      },
      selector: {
        matchLabels: {
          app: "matter-server",
        },
      },
      template: {
        metadata: {
          labels: {
            app: "matter-server",
          },
        },
        spec: {
          // Use host network for mDNS/Thread discovery
          hostNetwork: true,
          dnsPolicy: "ClusterFirstWithHostNet",
          // Same node as Home Assistant: Thread/Matter commissioning has to
          // happen on the segment the devices are on.
          nodeSelector: onNode(BRINK_SERVER),
          initContainers: [
            {
              name: "chown-data",
              image: "docker.io/library/alpine:3.25",
              command: ["chown", "-R", "1000:1000", "/data"],
              securityContext: { runAsUser: 0, runAsGroup: 0 },
              volumeMounts: [
                {
                  name: "data",
                  mountPath: "/data",
                },
              ],
            },
          ],
          containers: [
            {
              name: "matter-server",
              image: "ghcr.io/matter-js/matterjs-server:1.6.2",
              securityContext: { runAsUser: 1000, runAsGroup: 1000 },
              // `--primary-interface eno1`: with hostNetwork the pod sees the
              // overlay, flannel and every veth too. matter.js recommends
              // pinning on multi-interface hosts; eno1 is the Brink LAN
              // (`lanInterface` in setup's hosts/nixos/brink-server).
              args: [
                "--storage-path",
                "/data",
                "--log-level",
                "info",
                "--primary-interface",
                "eno1",
              ],
              ports: [
                {
                  containerPort: 5580,
                  name: "websocket",
                  protocol: "TCP",
                },
              ],
              env: [
                {
                  name: "TZ",
                  value: "Europe/Berlin",
                },
              ],
              volumeMounts: [
                {
                  name: "data",
                  mountPath: "/data",
                },
              ],
              resources: {
                requests: {
                  memory: "256Mi",
                  cpu: "100m",
                },
                limits: {
                  memory: "512Mi",
                  cpu: "500m",
                },
              },
              livenessProbe: {
                tcpSocket: {
                  port: 5580,
                },
                initialDelaySeconds: 30,
                periodSeconds: 30,
                timeoutSeconds: 5,
              },
              readinessProbe: {
                tcpSocket: {
                  port: 5580,
                },
                initialDelaySeconds: 10,
                periodSeconds: 10,
                timeoutSeconds: 5,
              },
            },
          ],
          volumes: [
            {
              name: "data",
              persistentVolumeClaim: {
                claimName: matterServerDataPVC.metadata.name,
              },
            },
          ],
        },
      },
    },
  },
  { dependsOn: [matterServerDataPVC] },
);

// Matter Server Service
const matterServerService = new k8s.core.v1.Service("matter-server-service", {
  metadata: {
    name: "matter-server",
    namespace: namespace.metadata.name,
  },
  spec: {
    type: "ClusterIP",
    selector: {
      app: "matter-server",
    },
    ports: [
      {
        port: 5580,
        targetPort: 5580,
        name: "websocket",
        protocol: "TCP",
      },
    ],
  },
});

// Home Assistant Service — ClusterIP.
//
// The endpoint is the *node* address, not a pod IP, because the pod runs
// hostNetwork. That is what makes cross-node traffic to it get masqueraded,
// and hence why trusted_proxies must include the overlay range as well as the
// pod CIDR. See the note in the setup instructions at the bottom of this file.
const homeassistantService = new k8s.core.v1.Service("homeassistant-service", {
  metadata: {
    name: "homeassistant",
    namespace: namespace.metadata.name,
  },
  spec: {
    type: "ClusterIP",
    selector: {
      app: "homeassistant",
    },
    ports: [
      {
        port: 80,
        targetPort: 8123,
        name: "http",
        protocol: "TCP",
      },
    ],
  },
});

// The host rules, shared by the internal and public Ingresses below so the two
// cannot drift apart.
const homeassistantIngressRules = [
  {
    host: "home.mvissing.de",
    http: {
      paths: [
        {
          path: "/",
          pathType: "Prefix" as const,
          backend: {
            service: {
              name: homeassistantService.metadata.name,
              port: {
                number: 80,
              },
            },
          },
        },
      ],
    },
  },
];

// Ingress for Home Assistant
const homeassistantIngress = new k8s.networking.v1.Ingress(
  "homeassistant-ingress",
  {
    metadata: {
      name: "homeassistant",
      namespace: namespace.metadata.name,
      annotations: {
        // ⚠️ Do not block the deploy waiting for an address.
        //
        // Pulumi awaits an Ingress becoming ready, which means an ingress
        // controller assigning it an address. Until Traefik is deployed there
        // is no IngressClass at all, so that can never happen and the deploy
        // hangs — on a resource that is a declaration, not a running thing.
        //
        // Traefik is deployed now, so this could come out — but it stays:
        // the Ingress is a declaration, and blocking a deploy on a controller
        // reconciling it buys nothing.
        //
        // ⚠️ Note there is no LAN fallback. hostNetwork means Home Assistant
        // does listen on 192.168.1.2:8123, but brink-server's firewall allows
        // only port 22 (deliberately — reverted 2026-08-07). If Traefik or its
        // certificate is broken, the way in is `kubectl port-forward`.
        "pulumi.com/skipAwait": "true",
        "traefik.ingress.kubernetes.io/router.entrypoints": "websecure",
        "cert-manager.io/cluster-issuer": activeClusterIssuer,

        // Redirect HTTP to HTTPS
        "traefik.ingress.kubernetes.io/redirect-entry-point": "websecure",
        "traefik.ingress.kubernetes.io/redirect-permanent": "true",

        // Homepage dashboard discovery
        "gethomepage.dev/enabled": "true",
        "gethomepage.dev/name": "Home Assistant",
        "gethomepage.dev/description": "Home Automation",
        "gethomepage.dev/group": "Home",
        "gethomepage.dev/icon": "home-assistant",
        "gethomepage.dev/pod-selector": "app=homeassistant",
        "gethomepage.dev/href": "https://home.mvissing.de/auth/oidc/redirect",
      },
    },
    spec: {
      ingressClassName: "traefik",
      rules: homeassistantIngressRules,
      tls: [
        {
          secretName: "homeassistant-tls",
          hosts: ["home.mvissing.de"],
        },
      ],
    },
  },
);

// Public Ingress for Home Assistant — the same route, served by the
// internet-facing Traefik on ionos instead of the site-local one.
//
// A second Ingress rather than a class change on the one above: split-horizon
// DNS points *.mvissing.de at the site's own ingress VIP from inside either
// home, so LAN clients keep reaching Home Assistant over the LAN and only
// genuinely external clients traverse ionos. Both name the same TLS Secret.
//
// ⚠️ **No forward-auth in front of this**, and that is a decision rather than an
// omission. Home Assistant's own login is the public front door. Putting
// Authentik's outpost in front would protect the browser UI but break the
// companion app, `/api/webhook/*` and Cast, all of which authenticate with
// bearer tokens rather than a browser session cookie. The mitigations that
// remain are therefore Home Assistant's own: MFA on every account, and the
// `ip_ban` settings under Settings > System > Network. ⚠️ As of writing
// `login_attempts_threshold` is -1 there, which means failed logins are counted
// but *never* result in a ban — accepted deliberately, but it is the one knob
// to reach for first if this address starts attracting attention.
//
// ⚠️ Requests arrive here from `traefik-public`, which runs hostNetwork on
// ionos and so reaches Home Assistant as 100.64.0.1. That is already inside the
// `trusted_proxies` list recorded in the setup notes below (100.64.0.0/24), so
// no Home Assistant-side change is needed — which is fortunate, because per
// those notes the setting is UI-only and YAML for it is silently ignored.
//
// The three annotations the internal Ingress carries and this one must not —
// the cert-manager issuer, the homepage tiles, and the HTTP→HTTPS redirect —
// are explained on the equivalent Authentik Ingress in auth/authentik.ts.
const homeassistantPublicIngress = new k8s.networking.v1.Ingress(
  "homeassistant-public-ingress",
  {
    metadata: {
      name: "homeassistant-public",
      namespace: namespace.metadata.name,
      annotations: {
        // ⚠️ Required for a second reason here, on top of the one above:
        // `traefik-public` runs with no Service and with `publishedService`
        // disabled (infrastructure/traefik-public.ts), so it never writes an
        // address into `status.loadBalancer` — which is precisely what Pulumi
        // waits for. Without this the deploy blocks forever.
        "pulumi.com/skipAwait": "true",
        "traefik.ingress.kubernetes.io/router.entrypoints": "websecure",
      },
    },
    spec: {
      ingressClassName: publicIngressClass,
      rules: homeassistantIngressRules,
      tls: [
        {
          secretName: "homeassistant-tls",
          hosts: ["home.mvissing.de"],
        },
      ],
    },
  },
);

export {
  namespace as homeassistantNamespace,
  homeassistantDeployment,
  homeassistantService,
  homeassistantIngress,
  homeassistantPublicIngress,
};

// Setup Instructions:
//
// 1. Extract configuration from QCOW2 backup (on maxdata host):
//    # Mount qcow2 image
//    sudo modprobe nbd max_part=8
//    sudo qemu-nbd -c /dev/nbd0 ~/homeassistant/haos_ova-13.2.qcow2
//    sudo mkdir -p /mnt/hass-backup
//    sudo mount /dev/nbd0p2 /mnt/hass-backup
//
//    # Extract configuration
//    sudo mkdir -p /tank/k8s/nfs/homeassistant
//    sudo cp -a /mnt/hass-backup/config/* /tank/k8s/nfs/homeassistant/
//    sudo chown -R 1000:1000 /tank/k8s/nfs/homeassistant
//
//    # Cleanup
//    sudo umount /mnt/hass-backup
//    sudo qemu-nbd -d /dev/nbd0
//
// 2. Update configuration.yaml for Kubernetes:
//    # Add PostgreSQL recorder
//    recorder:
//      db_url: postgresql://homeassistant:PASSWORD@postgres-rw.database.svc.cluster.local:5432/homeassistant
//      purge_keep_days: 30
//      commit_interval: 1
//      auto_purge: true
//
//    # ⚠️ Do NOT put `http:` here — it will be silently ignored.
//    #
//    # As of 2026.8 the http integration is configured from the UI under
//    # Settings > System > Network and stored in .storage/http on the config
//    # volume. YAML is migrated exactly once, on the first boot that has an
//    # `http:` block. A fresh instance that boots without one records
//    # yaml_migration_done and ignores YAML from then on, so adding the block
//    # later does nothing at all — Traefik keeps returning 400 while Home
//    # Assistant looks perfectly healthy. Migration also stages YAML as a
//    # *pending* config on a 5-minute auto-revert trial, so even a first boot
//    # needs a UI promote to make it stick. There is no YAML-only path.
//    #
//    # Set via the UI (reachable through `kubectl port-forward`, which sends
//    # no X-Forwarded-For and so bypasses the trust check):
//    #   use_x_forwarded_for: true
//    #   trusted_proxies: 10.42.0.0/16, 100.64.0.0/24
//    #
//    # Both entries are required. Traefik running on the same node as Home
//    # Assistant arrives as its pod IP, but Home Assistant runs hostNetwork,
//    # so its Service endpoint is the node address — outside the pod CIDR,
//    # which means k3s masquerades traffic from another node's Traefik to that
//    # node's overlay IP (verified: 100.64.0.5 for maxdata). Trusting only the
//    # pod CIDR works at Brink and fails at Winkel.
//
//    # Add Prometheus metrics
//    prometheus:
//      namespace: homeassistant
//
//    # Remove or comment out any SQLite db_url references
//
// 3. Configure Authentik OAuth2/OIDC Provider:
//    a. Go to Authentik UI (https://auth.mvissing.de)
//    b. Create new OAuth2/OpenID Provider:
//       - Name: Home Assistant
//       - Client type: Confidential
//       - Redirect URIs: https://home.mvissing.de/auth/external/callback
//       - Scopes: openid profile email
//    c. Create new Application:
//       - Name: Home Assistant
//       - Slug: homeassistant
//       - Provider: (select provider from step b)
//    d. Note the Client ID and Client Secret
//
// 4. Deploy with: pulumi up
//
// 5. Access Home Assistant at: https://home.mvissing.de
//
// 6. Install HACS (Home Assistant Community Store):
//    - Follow: https://hacs.xyz/docs/setup/download
//
// 7. Install OIDC authentication via HACS:
//    - HACS → Integrations → Explore & Download Repositories
//    - Search: "OIDC Authentication" or "OpenID Connect"
//    - Download and restart Home Assistant
//
// 8. Configure OIDC integration:
//    - Settings → Devices & Services → Add Integration
//    - Search: "OIDC"
//    - Issuer URL: https://auth.mvissing.de/application/o/homeassistant/
//    - Client ID: (from Authentik)
//    - Client Secret: (from Authentik)
//
// Architecture:
// - Home Assistant: Official container image
// - Matter Server: matter.js server (matterjs-server) for Matter protocol support
// - PostgreSQL: Shared database cluster (CloudNativePG)
// - Storage: local-path on brink-server for configuration (10Gi) and Matter data (1Gi)
// - Ingress: Traefik with Let's Encrypt TLS
// - Authentication: OAuth2/OIDC via Authentik (using custom component)
// - Monitoring: Prometheus metrics at /api/prometheus
//
// Storage:
// - Config: PVC homeassistant-config (local-path, brink-server, 10Gi)
// - Matter Server: PVC matter-server-data (local-path, brink-server, 1Gi)
// - Database: PostgreSQL cluster in database namespace
// - Backup: sanoid snapshots of brink-server's `main/k8s`, pulled to maxdata
//   by syncoid (setup repo: hosts/nixos/brink-server/backup.nix)
//
// Important Notes:
// - Home Assistant MUST run as single replica (no multi-instance support)
// - Do NOT use Authentik forward auth middleware on ingress (breaks OAuth2 flow)
// - HA handles its own authentication via OIDC
// - Prometheus metrics exposed at :8123/api/prometheus (requires long-lived token)
//
// Add-ons:
// - Container mode does NOT support Home Assistant Add-on Store
// - Deploy add-ons as separate K8s deployments (MQTT, Zigbee2MQTT, Node-RED, etc.)
// - See plan documentation for USB device passthrough options
//
// Matter Server Setup:
// 1. Storage is provisioned by local-path; ownership is fixed by the
//    `chown-data` init container — nothing to prepare by hand.
//
// 2. Deploy Matter Server: pulumi up
//
// 3. Add Matter integration in Home Assistant:
//    - Settings → Devices & Services → Add Integration
//    - Search: "Matter (BETA)"
//    - Select "Matter (BETA)"
//    - URL: ws://matter-server.homeassistant.svc.cluster.local:5580/ws
//    - Or use the hostname directly: ws://matter-server:5580/ws
//
// 4. Commission Matter devices:
//    - Settings → Devices & Services → Matter → Add Device
//    - Scan the QR code or enter the setup code from your Matter device
//    - Device will be commissioned and added to Home Assistant
//
// Notes:
// - Matter Server uses hostNetwork for mDNS/Thread discovery
// - WebSocket API on port 5580 for Home Assistant communication
// - Data stored on the matter-server-data PVC (local-path on brink-server)
// - Dashboard: the server also serves a web UI on :5580 (not exposed)
// - Matter devices remain commissioned even if HA restarts
