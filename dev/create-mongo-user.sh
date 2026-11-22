#!/usr/bin/env bash
# Creates (or resets) the read-only MongoDB user dataq-dev on dart and writes .env.dev for the
# development stack. Run it yourself: it asks for the MongoDB admin password on dart.
# The new user's password is random; it is never shown and stays out of shell history and ps.
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=${DART_HOST:-dart}
DB=dataq-analyzer
[[ -e .env.dev ]] && { echo ".env.dev exists; remove it first to create a new user/password"; exit 1; }

PW=$(openssl rand -hex 24)
TOKEN=$(openssl rand -hex 32)
REMOTE_PW=$(ssh "$HOST" 'umask 077; mktemp')
printf %s "$PW" | ssh "$HOST" "cat > $REMOTE_PW"
echo "MongoDB admin password on $HOST:"
ssh -t "$HOST" "NEW_PW=\$(cat $REMOTE_PW); rm -f $REMOTE_PW; export NEW_PW;
  docker exec -it -e NEW_PW mongodb mongosh -u admin -p --authenticationDatabase admin --quiet --eval '
    const d = db.getSiblingDB(\"$DB\");
    const roles = [{role: \"read\", db: \"$DB\"}];
    if (d.getUser(\"dataq-dev\")) { d.updateUser(\"dataq-dev\", {pwd: process.env.NEW_PW, roles}); print(\"user dataq-dev updated\"); }
    else { d.createUser({user: \"dataq-dev\", pwd: process.env.NEW_PW, roles}); print(\"user dataq-dev created (read-only)\"); }'"
ssh "$HOST" "rm -f $REMOTE_PW"

umask 077
cat > .env.dev <<ENVEOF
MONGO_URL=mongodb://dataq-dev:$PW@10.13.8.220:27017/$DB?authSource=$DB
MONGO_DB=$DB
API_TOKENS=$TOKEN
DATAQ_STORE_TOKEN=$TOKEN
LOG_LEVEL=info
ENVEOF
echo "Wrote .env.dev. Start the dev stack with ./dev.sh up"
