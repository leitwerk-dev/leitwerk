{{- define "dev.name" -}}
{{- printf "%s-dev" .Release.Name | trunc 58 | trimSuffix "-" -}}
{{- end -}}
{{- define "dev.labels" -}}
app.kubernetes.io/name: leitwerk-dev
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}
{{- define "dev.security" -}}
allowPrivilegeEscalation: false
capabilities:
  drop: ["ALL"]
readOnlyRootFilesystem: true
{{- end -}}
{{- define "dev.env" -}}
- name: LEITWERK_DEV_HOST
  value: "0.0.0.0"
- name: LEITWERK_DEV_ROOT
  value: /app/dev
- name: LEITWERK_DEV_SOCKET
  value: /control/session.sock
- name: LEITWERK_DEV_UI_URL
  value: {{ printf "https://%s" (required "Set uiHost" .Values.uiHost) | quote }}
{{- if .Values.base }}
- name: LEITWERK_DEV_BASE
  value: {{ .Values.base | quote }}
{{- end }}
{{- end -}}
