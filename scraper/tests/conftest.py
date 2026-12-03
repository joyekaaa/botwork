from pathlib import Path
import sys

SCRAPER_ROOT = Path(__file__).resolve().parent.parent
if str(SCRAPER_ROOT) not in sys.path:
    sys.path.insert(0, str(SCRAPER_ROOT))
