"""Validate private CSV exports; print row numbers/counts, never customer IDs.

python3 scripts/validate-conversion-feeds.py Upload.csv Retractions.csv \
  --name 'Your conversion action' [--baseline prior-upload.csv]
"""
import argparse
import csv
import re
from datetime import datetime

UPLOAD = ['Google Click ID', 'Conversion Name', 'Conversion Time']
RETRACTIONS = ['Google Click ID', 'Conversion Name', 'Conversion Time', 'Adjustment Time', 'Adjustment Type']
TIME = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+05:30$')


def read(path, headers, name, errors):
    with open(path, encoding='utf-8-sig', newline='') as handle:
        data = list(csv.reader(handle))
    if not data or data[0] != headers:
        errors.append('Incorrect headers')
        return []
    result = []
    for index, row in enumerate(data[1:], 2):
        if len(row) != len(headers) or not row[0] or row[1] != name:
            errors.append(f'Invalid values at row {index}')
            continue
        try:
            for value in [row[2]] + ([row[3]] if headers == RETRACTIONS else []):
                if not TIME.fullmatch(value):
                    raise ValueError()
                datetime.fromisoformat(value)
            if headers == RETRACTIONS and (row[4] != 'RETRACT' or row[3] <= row[2]):
                raise ValueError()
        except ValueError:
            errors.append(f'Invalid time or adjustment at row {index}')
            continue
        result.append(row)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('upload')
    parser.add_argument('retractions')
    parser.add_argument('--name', required=True)
    parser.add_argument('--baseline')
    args = parser.parse_args()
    errors = []
    upload = read(args.upload, UPLOAD, args.name, errors)
    retractions = read(args.retractions, RETRACTIONS, args.name, errors)
    if len({row[0] for row in upload}) != len(upload):
        errors.append('Duplicate active GCLID')
    retired = {(row[0], row[2]) for row in retractions}
    if len(retired) != len(retractions):
        errors.append('Duplicate retracted episode')
    if retired & {(row[0], row[2]) for row in upload}:
        errors.append('The same episode is both active and retracted')
    if args.baseline:
        baseline = read(args.baseline, UPLOAD, args.name, errors)
        missing = 0
        for old in baseline:
            candidates = [row for row in upload + retractions if row[0] == old[0]]
            if not any(abs((datetime.fromisoformat(row[2]) - datetime.fromisoformat(old[2])).total_seconds()) <= 120 for row in candidates):
                missing += 1
        if missing:
            errors.append(f'{missing} prior conversions missing or changed by more than 120 seconds')
        print(f'Baseline: {len(baseline)}; preserved or retracted: {len(baseline) - missing}')
    print(f'Upload: {len(upload)}; Retractions: {len(retractions)}')
    for error in errors:
        print('ERROR:', error)
    print('FAIL' if errors else 'PASS')
    return bool(errors)


if __name__ == '__main__':
    raise SystemExit(main())
