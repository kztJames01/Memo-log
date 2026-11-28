def compute_total(items):
    total = 0
    for item in items:
        total += item
    return total


def apply_discount(total, percent):
    return total - (total * percent) / 100
