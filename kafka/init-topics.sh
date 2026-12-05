#!/bin/sh
set -eu

bootstrap_server="kafka:19092"
topics_cli="/opt/kafka/bin/kafka-topics.sh"

for topic in chat-moderation chat-moderation-results chat-summary chat-summary-results; do
  if "$topics_cli" --bootstrap-server "$bootstrap_server" --list | grep -Fxq "$topic"; then
    partition_count=$("$topics_cli" --bootstrap-server "$bootstrap_server" --describe --topic "$topic" \
      | sed -n 's/.*PartitionCount: \([0-9][0-9]*\).*/\1/p' | head -n 1)

    if [ -z "$partition_count" ]; then
      echo "Unable to read partition count for topic $topic" >&2
      exit 1
    fi

    if [ "$partition_count" -lt 12 ]; then
      "$topics_cli" --bootstrap-server "$bootstrap_server" --alter --topic "$topic" --partitions 12
    fi
  else
    "$topics_cli" --bootstrap-server "$bootstrap_server" --create \
      --topic "$topic" --partitions 12 --replication-factor 1
  fi
done
