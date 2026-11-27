"""Free US listing + sold data via HomeHarvest (MIT, scrapes Realtor.com).

Called by `node src/cli.js scrape <job>` for jobs with "runner": "homeharvest".
Writes the results as a JSON array to the path given by --out.

Setup once:  pip install -U homeharvest
Manual use:  python scripts/homeharvest_fetch.py --location "Austin, TX" --listing-type sold --past-days 180 --out data/raw/x.json
"""
import argparse
import json
import math

from homeharvest import scrape_property


def clean(value):
    """Make pandas values JSON-safe (NaN -> None, timestamps -> ISO strings)."""
    if value is None:
        return None
    if isinstance(value, float) and math.isnan(value):
        return None
    if hasattr(value, "isoformat"):
        try:
            return value.isoformat()
        except ValueError:  # NaT
            return None
    if isinstance(value, (list, dict, str, int, float, bool)):
        return value
    return str(value)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--location", required=True)
    p.add_argument("--listing-type", default="sold", choices=["for_sale", "sold", "pending", "for_rent"])
    p.add_argument("--past-days", type=int, default=None)
    p.add_argument("--limit", type=int, default=None)
    p.add_argument("--out", required=True)
    a = p.parse_args()

    kwargs = {"location": a.location, "listing_type": a.listing_type}
    if a.past_days:
        kwargs["past_days"] = a.past_days
    if a.limit:
        kwargs["limit"] = a.limit

    df = scrape_property(**kwargs)
    rows = [{k: clean(v) for k, v in rec.items()} for rec in df.to_dict(orient="records")]
    with open(a.out, "w", encoding="utf-8") as f:
        json.dump(rows, f)
    print(f"homeharvest: {len(rows)} {a.listing_type} properties for {a.location}")


if __name__ == "__main__":
    main()
