import os


def get_price(product_id):
    variant = "changed" if os.environ.get("VARIANT") == "changed" else "baseline"
    if product_id == 0:
        raise ValueError("unknown product v2" if variant == "changed" else "unknown product")
    return {"id": product_id, "price": 120 if variant == "changed" else 100}
