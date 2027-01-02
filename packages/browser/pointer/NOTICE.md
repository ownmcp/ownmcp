# Source of the pointer movements

`movements.json` holds mouse movements of 17 people from the dataset **AdSERP: A Versatile Dataset of Mouse and Eye Movements on Search Engine Results Pages** by Kayhan Latifzadeh, Jacek Gwizdka and Luis A. Leiva, 2025.

- Dataset: https://doi.org/10.5281/zenodo.15236546, file `mouse-movement-data.zip`
- Paper: https://doi.org/10.1145/3726302.3730325
- Licence: Creative Commons Attribution 4.0 International (`CC-BY-4.0`), https://creativecommons.org/licenses/by/4.0/

Changes: `scripts/pointer-movements.ts` picks 17 of the 47 people, cuts their recordings into 3,838 movements of at most 4 s and 532 pauses before a press, and sorts them by length. Each movement starts at zero, in place and in time. The file has no name or number of a person, no page, no address and no date.

The people gave written consent, and the Ethics Review Panel of the University of Luxembourg approved the study (ERP 21-055). The consent form is not public, so nobody here has read what it says about reuse.
