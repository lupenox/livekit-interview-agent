#!/usr/bin/env bash
# functions

cleanup() {
    kill "$pid1"
}

#end functions

cd "$(dirname "$0")"

if [ -d ".venv" ]; then
    source .venv/bin/activate
else
    python3 -m venv .venv
    source .venv/bin/activate
    pip install -r requirements.txt
fi

python3 agent.py dev &
pid1=$! 
sleep 2
trap cleanup EXIT
cd frontend && npm run dev

