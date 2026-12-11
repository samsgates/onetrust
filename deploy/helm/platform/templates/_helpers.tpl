{{- define "platform.name" -}}{{ .Release.Name }}{{- end -}}
{{- define "platform.labels" -}}
app.kubernetes.io/part-of: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end -}}
{{- define "platform.selector" -}}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}
{{- define "platform.image" -}}{{ .root.Values.image.registry }}/platform-{{ .name }}:{{ .root.Values.image.tag }}{{- end -}}
{{- define "platform.secretEnv" -}}
- name: {{ .env }}
  valueFrom: { secretKeyRef: { name: {{ .root.Values.existingSecret }}, key: {{ .key }}{{ if .optional }}, optional: true{{ end }} } }
{{- end -}}
{{/* Environment shared by the API, the worker and the migrate job. */}}
{{- define "platform.apiEnv" -}}
- { name: NODE_ENV, value: production }
- { name: PORT, value: "{{ .Values.components.api.port }}" }
- { name: LOG_LEVEL, value: {{ .Values.logLevel | quote }} }
- { name: PUBLIC_BASE_URL, value: {{ .Values.publicBaseUrl | quote }} }
- { name: CONSOLE_ORIGIN, value: {{ .Values.consoleOrigin | quote }} }
- { name: COOKIE_SECURE, value: "true" }
- { name: SIGNING_KEY_ID, value: bundle-key-1 }
- { name: CLICKHOUSE_URL, value: {{ .Values.clickhouse.url | quote }} }
- { name: CLICKHOUSE_USER, value: {{ .Values.clickhouse.user | quote }} }
- { name: CLICKHOUSE_DATABASE, value: {{ .Values.clickhouse.database | quote }} }
- { name: GATEWAY_INTERNAL_URL, value: "http://{{ .Release.Name }}-gateway:{{ .Values.components.gateway.internalPort }}" }
- { name: INTELLIGENCE_URL, value: "http://{{ .Release.Name }}-intelligence:{{ .Values.components.intelligence.port }}" }
{{- if .Values.ingress.enabled }}
- { name: GATEWAY_PUBLIC_URL, value: "https://{{ .Values.ingress.hosts.gateway }}" }
- { name: OTLP_PUBLIC_URL, value: "https://{{ .Values.ingress.hosts.ingest }}" }
{{- end }}
- { name: OPENFGA_API_URL, value: {{ .Values.openfga.apiUrl | quote }} }
- { name: OPENFGA_STORE_ID, value: {{ .Values.openfga.storeId | quote }} }
- { name: OPENFGA_MODEL_ID, value: {{ .Values.openfga.modelId | quote }} }
- { name: LOCAL_AUTH_ENABLED, value: {{ .Values.auth.localAuthEnabled | quote }} }
- { name: OIDC_ISSUER, value: {{ .Values.auth.oidc.issuer | quote }} }
- { name: OIDC_CLIENT_ID, value: {{ .Values.auth.oidc.clientId | quote }} }
- { name: OIDC_AUDIENCE, value: {{ .Values.auth.oidc.audience | quote }} }
- { name: OIDC_DEFAULT_ROLE, value: {{ .Values.auth.oidc.defaultRole | quote }} }
- { name: DEFAULT_TENANT_SLUG, value: {{ .Values.seed.tenantSlug | quote }} }
- { name: STORAGE_DRIVER, value: {{ .Values.storage.driver | quote }} }
- { name: STORAGE_LOCAL_DIR, value: /var/lib/platform/objects }
- { name: S3_BUCKET, value: {{ .Values.storage.s3.bucket | quote }} }
- { name: S3_REGION, value: {{ .Values.storage.s3.region | quote }} }
- { name: S3_ENDPOINT, value: {{ .Values.storage.s3.endpoint | quote }} }
{{ include "platform.secretEnv" (dict "root" . "env" "DATABASE_URL" "key" "database-url") }}
{{ include "platform.secretEnv" (dict "root" . "env" "AUTH_TOKEN_SECRET" "key" "auth-token-secret") }}
{{ include "platform.secretEnv" (dict "root" . "env" "DATA_ENCRYPTION_KEY" "key" "data-encryption-key") }}
{{ include "platform.secretEnv" (dict "root" . "env" "INTERNAL_SERVICE_TOKEN" "key" "internal-service-token") }}
{{ include "platform.secretEnv" (dict "root" . "env" "SIGNING_PRIVATE_KEY_PEM" "key" "signing-private-key.pem") }}
{{ include "platform.secretEnv" (dict "root" . "env" "CLICKHOUSE_PASSWORD" "key" "clickhouse-password") }}
{{ include "platform.secretEnv" (dict "root" . "env" "OPENFGA_API_TOKEN" "key" "openfga-api-token" "optional" true) }}
{{- end -}}
{{- define "platform.pod" -}}
securityContext: {{ toJson .Values.podSecurityContext }}
{{- with .Values.imagePullSecrets }}
imagePullSecrets: {{ toJson . }}
{{- end }}
{{- with .Values.nodeSelector }}
nodeSelector: {{ toJson . }}
{{- end }}
{{- with .Values.tolerations }}
tolerations: {{ toJson . }}
{{- end }}
{{- with .Values.affinity }}
affinity: {{ toJson . }}
{{- end }}
{{- end -}}
