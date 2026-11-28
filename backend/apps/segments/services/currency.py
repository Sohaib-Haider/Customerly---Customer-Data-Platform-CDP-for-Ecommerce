"""CLV-only currency conversion; canonical business amounts are never changed."""
from dataclasses import dataclass, asdict
from datetime import date, timedelta
from decimal import Decimal, InvalidOperation
from functools import lru_cache
import json
import re
from urllib.request import urlopen
from urllib.error import URLError
import threading

from .results import SegmentError

MONEY_FEATURES = ['monetary', 'avg_order_value', 'max_single_order_value', 'min_single_order_value']
_RATE_LOCK = threading.Lock()

@dataclass(frozen=True)
class Conversion:
    currency: str
    rate_to_gbp: str
    rate_date: str
    provider: str

    def frame_to_gbp(self, frame):
        result = frame.copy()
        result.loc[:, MONEY_FEATURES] = result.loc[:, MONEY_FEATURES] * float(self.rate_to_gbp)
        return result

    def prediction(self, amount):
        gbp = max(0.0, float(amount))
        return {'predicted_revenue': float(Decimal(str(gbp)) / Decimal(self.rate_to_gbp)),
                'predicted_revenue_gbp': gbp, 'currency': self.currency, 'horizon_days': 90}

    def metadata(self):
        return {'currency': self.currency, 'model_currency': 'GBP', 'currency_conversion': asdict(self),
                'conversion_policy': 'All monetary features use one observation-date reference rate; output uses its inverse.'}

@lru_cache(maxsize=2048)
def _reference_rate(currency, requested_date):
    try:
        url = f'https://api.frankfurter.dev/v2/rate/{currency}/GBP?date={requested_date}'
        with urlopen(url, timeout=10) as response:
            data = json.loads(response.read(65536))
        rate = Decimal(str(data['rate']))
        effective = date.fromisoformat(data['date'])
        requested = date.fromisoformat(requested_date)
        if (data['base'].upper() != currency or data['quote'].upper() != 'GBP'
                or not rate.is_finite() or rate <= 0 or effective > requested
                or (requested - effective).days > 10):
            raise ValueError('Invalid or stale reference rate')
        return Conversion(currency, str(rate), effective.isoformat(), 'Frankfurter v2 blended reference rate')
    except (URLError, TimeoutError, OSError, ValueError, KeyError, TypeError, InvalidOperation):
        raise SegmentError('currency_rate_unavailable',
            'A valid GBP conversion rate is unavailable for this currency and observation date. Retry when rates are available.') from None

def conversion(currency, observation_date):
    from ..predictors.clv.features import observation_cutoff
    if not isinstance(currency, str) or not re.fullmatch('[A-Z]{3}', currency):
        raise SegmentError('unsupported_currency', 'Declare the source currency using a three-letter currency code.')
    cutoff = observation_cutoff(observation_date).date()
    if currency == 'GBP':
        return Conversion('GBP', '1', cutoff.isoformat(), 'identity')
    requested = min(cutoff - timedelta(days=1), date.today()).isoformat()
    # Cache and lock prevent concurrent workers fetching the same rate repeatedly.
    with _RATE_LOCK:
        return _reference_rate(currency, requested)
