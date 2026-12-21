#!/usr/bin/env python3
"""Export ADOS-PAL interactions for fine-tuning."""

import json
import sqlite3
import os
from pathlib import Path


def export_sft_data(app_id="ados", output_file="pal-ados-train.jsonl"):
    """
    Export ADOS conversations tagged with the specified app_id
    for supervised fine-tuning of PAL.
    """

    # Path to the ADOS SQLite database
    db_path = Path("/mnt/storage/ADOS/.agents/skills") / f"{app_id.lower()}.db"

    # Try common locations
    locations = [
        Path("/mnt/storage/ADOS/.agents/skills"),
        Path("/mnt/storage/ADOS/.firebase"),
        Path.cwd() / ".agents",
    ]

    actual_db = None
    for loc in locations:
        if (loc / f"{app_id}.db").exists():
            actual_db = loc / f"{app_id}.db"
            break

    if not actual_db:
        print(f"❌ Could not find {app_id}.db database")
        print("   Looking in: ", locations)
        return None

    conn = sqlite3.connect(str(actual_db))
    cursor = conn.cursor()

    # Find tables that might contain conversations
    cursor.execute("SELECT name FROM sqlite_master WHERE type='table'")
    tables = [row[0] for row in cursor.fetchall()]
    print(f"📊 Found tables: {tables}")

    # Look for conversation-related tables
    conversation_tables = [
        t for t in tables if any(kw in t.lower() for kw in ['conversation', 'chat', 'pal', 'interaction', 'message'])
    ]

    if not conversation_tables:
        # If no named conversation tables, look for tables with message-like columns
        print("🔍 No named conversation tables found, examining table structures...")
        for table in tables:
            cursor.execute(f"PRAGMA table_info({table})")
            columns = [row[1] for row in cursor.fetchall()]
            print(f"   {table}: {columns}")
        conversation_tables = tables  # Use all tables as potential conversation sources

    exported = 0
    skipped = 0

    with open(output_file, 'w') as f:
        for table in conversation_tables:
            try:
                cursor.execute(f"SELECT * FROM {table} LIMIT 1")
                columns = [description[0] for description in cursor.description]
                print(f"   Exporting from: {table} (columns: {columns})")

                cursor.execute(f"SELECT * FROM {table}")
                rows = cursor.fetchall()

                for row in rows:
                    # Convert row to dict based on columns
                    row_dict = dict(zip(columns, row))

                    # Look for PAL-related fields
                    # This depends on your database schema - adapt as needed
                    pal_fields = {
                        k: v
                        for k, v in row_dict.items()
                        if any(kw in k.lower() for kw in ['prompt', 'response', 'answer', 'question', 'content', 'message'])
                    }

                    if pal_fields:
                        # Create SFT format: { "prompt": ..., "completion": ... }
                        sft_entry = {
                            "prompt": pal_fields.get('question', pal_fields.get('prompt', '')),
                            "completion": pal_fields.get('answer', pal_fields.get('response', '')),
                            "context": pal_fields.get('context', ''),
                            "source": pal_fields.get('source', table),
                            "app_id": app_id
                        }

                        f.write(json.dumps(sft_entry) + "\n")
                        exported += 1
                    else:
                        skipped += 1

            except Exception as e:
                print(f"⚠️ Error exporting from {table}: {e}")
                skipped += 1

    conn.close()
    print(f"✅ Exported {exported} interactions to {output_file}")
    print(f"⏭️ Skipped {skipped} entries")
    return output_file


if __name__ == "__main__":
    export_sft_data()