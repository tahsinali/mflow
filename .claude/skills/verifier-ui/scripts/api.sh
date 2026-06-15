# API helpers for backend-route verification (role guards, validation, status codes)
# without driving the UI. Mints a Firebase ID token from email+password via the REST
# sign-in endpoint, then calls the backend with it. Works in bash and zsh.
#
# The web API key is non-secret (ships in frontend/.env as VITE_FIREBASE_API_KEY).
# SOURCE THIS FROM THE mflow REPO ROOT so frontend/.env is found:
#   cd ~/code/mflow && source .claude/skills/verifier-ui/scripts/api.sh
#   TOK=$(idtok packer@millstory.in "$PACKER_PW")
#   api POST "$TOK" /sublots '{"jobId":"0..0","drumCount":2,"quality":"normal"}'   # expect 403
#   api GET  "$TOK" "/tasks/reopenable"
# (no `set -e` / BASH_SOURCE on purpose — those break when sourced, esp. under zsh.)

KEY="${MFLOW_WEB_API_KEY:-$(grep VITE_FIREBASE_API_KEY frontend/.env 2>/dev/null | cut -d= -f2)}"
BASE="${MFLOW_API:-http://localhost:4000/api}"
[ -n "$KEY" ] || echo "api.sh: web API key not found — run from repo root or set MFLOW_WEB_API_KEY" >&2

idtok() { # email password -> idToken
  curl -s "https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=$KEY" \
    -H 'Content-Type: application/json' \
    -d "{\"email\":\"$1\",\"password\":\"$2\",\"returnSecureToken\":true}" \
    | python3 -c "import sys,json;print(json.load(sys.stdin).get('idToken',''))"
}

api() { # METHOD TOKEN PATH [BODY] -> prints "HTTP <code> -> <first 200 bytes>"
  if [ -n "$4" ]; then
    curl -s -o /tmp/_api_resp -w "HTTP %{http_code} -> " -X "$1" "$BASE$3" \
      -H "Authorization: Bearer $2" -H 'Content-Type: application/json' -d "$4"
  else
    curl -s -o /tmp/_api_resp -w "HTTP %{http_code} -> " -X "$1" "$BASE$3" \
      -H "Authorization: Bearer $2" -H 'Content-Type: application/json'
  fi
  head -c 200 /tmp/_api_resp; echo
}
