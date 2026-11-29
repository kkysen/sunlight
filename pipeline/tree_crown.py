"""Tree crowns from trunk diameter and species, for street-tree shade.

Allometry from the USDA Forest Service's Urban Tree Database
(McPherson, van Doorn, and Peper 2016, "Urban tree database and allometric equations",
General Technical Report PSW-GTR-253, data publication RDS-2016-0005,
https://doi.org/10.2737/RDS-2016-0005, the January 2020 corrected release):
its Northeast region ("NoEast") was measured on 831 street trees in Queens, New York,
so its equations fit NYC's own street trees.
For 21 species it gives tree height, crown diameter, and crown height
(the live crown's vertical extent: tree height minus the height of its lowest foliage)
from DBH in centimeters (`Data/TS6_Growth_coefficients.csv`, the NoEast `dbh` rows).

A species not among the 21 uses its genus's most common NYC species that is,
and any other tree a quadratic fit over all 799 NoEast broadleaf trees with a live crown
(`Data/TS3_Raw_tree_data.csv`; RMSE 3.1 m for height, 2.3 m for crown diameter, 2.8 m for crown height).
Evergreen genera without an equation use eastern white pine's (the region's only conifer).

The crown is modeled as an ellipsoid (the database's crown shape class 2):
a horizontal circle of the crown's radius, from the crown base up to the treetop.
"""

import functools
import math
from dataclasses import dataclass

# (equation name, coefficients a, b, c, ...), as named in the database's `TS4_Growth_eqn_forms.csv`.
# For the log and exponential forms the last coefficient is the regression's mean squared error.
Equation = tuple[str, tuple[float, ...]]


@dataclass(frozen=True)
class Species:
    code: str
    # Largest DBH measured for the species in the NoEast sample, in cm.
    # Beyond it the polynomials can bend down, so larger trees are evaluated at this DBH.
    max_dbh_cm: float
    height: Equation
    crown_diameter: Equation
    crown_height: Equation


# The NoEast rows of `TS6_Growth_coefficients.csv`, keyed by scientific name.
SPECIES: dict[str, Species] = {
    "Acer platanoides": Species("ACPL", 120.7, ('lin', (3.16827, 0.19507)), ('quad', (1.05784, 0.25365, -0.00083)), ('quad', (2.1127, 0.09666, 0.00067))),
    "Acer rubrum": Species("ACRU", 124.5, ('quad', (3.21698, 0.24941, -0.00065)), ('quad', (0.20703, 0.32103, -0.00152)), ('lin', (2.20449, 0.15467))),
    "Acer saccharinum": Species("ACSA1", 123.2, ('loglogw2', (0.42084, 1.68914, 0.00482)), ('cub', (0.73372, 0.3504, -0.00296, 1e-05)), ('loglogw1', (0.15143, 1.68838, 0.0443))),
    "Acer saccharum": Species("ACSA2", 105.7, ('lin', (3.14132, 0.23463)), ('quad', (0.79563, 0.28114, -0.0013)), ('lin', (1.83951, 0.19211))),
    "Aesculus hippocastanum": Species("AEHI", 90.2, ('quad', (1.36605, 0.31715, -0.00145)), ('cub', (0.16411, 0.36854, -0.00599, 4e-05)), ('lin', (1.1662, 0.16711))),
    "Fraxinus pennsylvanica": Species("FRPE", 122.7, ('loglogw1', (-0.00104, 2.0008, 0.04176)), ('cub', (-0.55792, 0.48266, -0.00527, 2e-05)), ('quad', (1.38179, 0.24946, -0.00095))),
    "Ginkgo biloba": Species("GIBI", 106.2, ('quad', (1.50395, 0.44055, -0.00251)), ('quad', (0.56506, 0.23562, -0.00074)), ('quad', (0.04776, 0.3524, -0.00197))),
    "Gleditsia triacanthos": Species("GLTR", 94.0, ('quad', (2.72568, 0.40207, -0.00231)), ('loglogw1', (-0.48922, 2.32541, 0.01534)), ('quad', (2.40141, 0.26137, -0.00119))),
    "Liquidambar styraciflua": Species("LIST", 111.8, ('cub', (1.22713, 0.4387, -0.00425, 2e-05)), ('quad', (0.20226, 0.2869, -0.0009)), ('quad', (0.78667, 0.28607, -0.0012))),
    "Malus": Species("MA2", 45.7, ('expow1', (1.0323, 0.02559, 0.0767)), ('quad', (0.44624, 0.33986, -0.00342)), ('expow1', (0.4298, 0.03133, 0.14681))),
    "Pinus strobus": Species("PIST", 95.4, ('loglogw1', (-0.28182, 2.25935, 0.04993)), ('quad', (0.26428, 0.28611, -0.00132)), ('loglogw1', (-0.2013, 1.97762, 0.10026))),
    "Platanus x acerifolia": Species("PLAC", 164.6, ('quad', (3.29515, 0.30021, -0.00109)), ('loglogw1', (-0.75195, 2.41418, 0.01977)), ('quad', (1.79463, 0.22161, -0.00068))),
    "Prunus serrulata": Species("PRSE2", 92.4, ('loglogw2', (0.20839, 1.34422, 0.00885)), ('cub', (1.57321, 0.29639, -0.00543, 4e-05)), ('loglogw1', (-1.06476, 2.08051, 0.11))),
    "Pyrus calleryana": Species("PYCA", 50.5, ('loglogw1', (0.39228, 1.55901, 0.02317)), ('lin', (0.41182, 0.28531)), ('loglogw1', (-0.51013, 2.04284, 0.05353))),
    "Quercus palustris": Species("QUPA", 127.8, ('lin', (2.97948, 0.24435)), ('cub', (0.58861, 0.37575, -0.00351, 2e-05)), ('lin', (1.99423, 0.17497))),
    "Quercus phellos": Species("QUPH", 113.0, ('loglogw1', (0.20016, 1.85242, 0.01859)), ('quad', (0.87983, 0.27243, -0.00077)), ('loglogw1', (-0.39341, 2.08108, 0.03402))),
    "Quercus rubra": Species("QURU", 171.7, ('quad', (2.98261, 0.30808, -0.00105)), ('quad', (1.13733, 0.27575, -0.00076)), ('quad', (1.45116, 0.25138, -0.00092))),
    "Tilia cordata": Species("TICO", 130.0, ('quad', (2.91533, 0.27146, -0.00098)), ('cub', (-1.14976, 0.44387, -0.00442, 2e-05)), ('quad', (1.94287, 0.21056, -0.00074))),
    "Tilia tomentosa": Species("TITO", 69.6, ('loglogw1', (0.2228, 1.69429, 0.01134)), ('loglogw2', (-1.14455, 2.59113, 0.00931)), ('quad', (0.08359, 0.36145, -0.00298))),
    "Ulmus americana": Species("ULAM", 155.7, ('quad', (2.72347, 0.31773, -0.00119)), ('cub', (2.38566, 0.12102, 0.0024, -2e-05)), ('loglogw2', (0.31149, 1.5835, 0.00556))),
    "Zelkova serrata": Species("ZESE", 77.5, ('loglogw1', (0.01056, 1.93455, 0.0362)), ('loglogw1', (-0.6785, 2.39897, 0.00585)), ('loglogw1', (-1.05694, 2.5337, 0.04988))),
}  # fmt: skip

# Genus fallbacks: the genus's species above with the most trees in NYC's Forestry Tree Points.
GENUS: dict[str, str] = {
    "Acer": "Acer platanoides",
    "Aesculus": "Aesculus hippocastanum",
    "Fraxinus": "Fraxinus pennsylvanica",
    "Ginkgo": "Ginkgo biloba",
    "Gleditsia": "Gleditsia triacanthos",
    "Liquidambar": "Liquidambar styraciflua",
    "Malus": "Malus",
    "Pinus": "Pinus strobus",
    "Platanus": "Platanus x acerifolia",
    "Prunus": "Prunus serrulata",
    "Pyrus": "Pyrus calleryana",
    "Quercus": "Quercus palustris",
    "Tilia": "Tilia cordata",
    "Ulmus": "Ulmus americana",
    "Zelkova": "Zelkova serrata",
}

# Quadratic fits (a, b, c) of the NoEast raw broadleaf trees, for every other deciduous tree.
POOLED = Species(
    "pooled",
    171.7,
    ("quad", (2.18412, 0.30237, -0.000987)),
    ("quad", (1.25254, 0.25231, -0.000704)),
    ("quad", (1.16868, 0.23301, -0.000737)),
)

# Genera that keep their leaves or needles all year, so their shade doesn't change with the season.
# Larches (Larix), dawn redwoods (Metasequoia), and bald cypresses (Taxodium) are conifers that drop their needles.
# Hollies (Ilex) in NYC are mostly American holly, which is evergreen.
EVERGREEN_GENERA = frozenset(
    {
        "Abies", "Cedrus", "Chamaecyparis", "Cryptomeria", "Cupressocyparis", "Cupressus", "Ilex",
        "Juniperus", "Picea", "Pinus", "Pseudotsuga", "Taxus", "Thuja", "Tsuga",
    }
)  # fmt: skip

CONIFER_FALLBACK = "Pinus strobus"


def evaluate(equation: Equation, x: float) -> float:
    """One of the database's equation forms at `x` (DBH in cm)."""
    name, k = equation
    if name == "lin":
        return k[0] + k[1] * x
    if name == "quad":
        return k[0] + k[1] * x + k[2] * x * x
    if name == "cub":
        return k[0] + k[1] * x + k[2] * x * x + k[3] * x**3
    if name == "loglogw1":
        return math.exp(k[0] + k[1] * math.log(math.log(x + 1)) + k[2] / 2)
    if name == "loglogw2":
        return math.exp(k[0] + k[1] * math.log(math.log(x + 1)) + math.sqrt(x) * k[2] / 2)
    if name == "expow1":
        return math.exp(k[0] + k[1] * x + k[2] / 2)
    raise ValueError(f"unknown equation form {name}")


def rising(equation: Equation, dbh_cm: float) -> float:
    """The equation's largest value at any DBH up to `dbh_cm`, in 1 cm steps,
    so a polynomial that bends down within the measured range never shrinks a larger tree."""
    best = evaluate(equation, dbh_cm)
    x = 1.0
    while x < dbh_cm:
        best = max(best, evaluate(equation, x))
        x += 1.0
    return best


def scientific_name(genusspecies: str) -> str:
    """`Platanus x acerifolia 'Bloodgood' - London planetree` to `Platanus x acerifolia`."""
    latin = genusspecies.split(" - ")[0]
    words = [w for w in latin.split() if not w.startswith("'") and not w.endswith("'")]
    if len(words) >= 3 and words[1] in ("x", "x."):
        return " ".join(words[:3])
    return " ".join(words[:2])


def species_for(genusspecies: str) -> tuple[Species, bool]:
    """The equations to use for a Forestry Tree Points `genusspecies`, and whether the tree is evergreen."""
    name = scientific_name(genusspecies)
    genus = name.split(" ")[0] if name else ""
    evergreen = genus in EVERGREEN_GENERA
    if name in SPECIES:
        return SPECIES[name], evergreen
    if genus in GENUS:
        return SPECIES[GENUS[genus]], evergreen
    if evergreen:
        return SPECIES[CONIFER_FALLBACK], evergreen
    return POOLED, evergreen


@dataclass(frozen=True)
class Crown:
    radius_m: float
    base_m: float
    top_m: float
    evergreen: bool


def crown(genusspecies: str, dbh_in: float) -> Crown:
    """The crown of a tree of this species and trunk diameter (inches, as NYC Parks records it)."""
    species, evergreen = species_for(genusspecies)
    return species_crown(species, evergreen, dbh_in)


# DBHs are recorded in whole inches, so a build sees only a few thousand distinct crowns.
@functools.cache
def species_crown(species: Species, evergreen: bool, dbh_in: float) -> Crown:
    dbh_cm = min(dbh_in * 2.54, species.max_dbh_cm)
    height = rising(species.height, dbh_cm)
    diameter = rising(species.crown_diameter, dbh_cm)
    crown_height = min(rising(species.crown_height, dbh_cm), height)
    return Crown(max(diameter, 0.0) / 2, height - crown_height, height, evergreen)
