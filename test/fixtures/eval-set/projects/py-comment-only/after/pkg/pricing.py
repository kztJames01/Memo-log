def compute_total(items):
    # accumulate every item; behavior is unchanged
    total = 0
    for item in items:
        total += item  # running sum

    return total


# Percent is 0-100.
def apply_discount(total, percent):
    # same formula as before
    return total - (total * percent) / 100
