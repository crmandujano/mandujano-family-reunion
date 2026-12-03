const ReactObj = window.React || React;
const { useState, useEffect, useMemo, useRef, createContext, useContext } = ReactObj;

// --- ACTIVITY & DATE HELPERS ---
const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
const EMAILJS_SERVICE_ID = "service_ii89aer";
const EMAILJS_TREE_CHANGE_TEMPLATE_ID = "template_family_change";

function toJsDate(val) {
    if (!val) return null;
    if (typeof val.toDate === 'function') return val.toDate();
    if (typeof val === 'object' && typeof val.seconds === 'number') return new Date(val.seconds * 1000);
    const d = new Date(val);
    return isNaN(d.getTime()) ? null : d;
}

function formatUpdatedDate(val) {
    const d = toJsDate(val);
    if (!d) return '';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatActivityDateTime(val) {
    const d = toJsDate(val);
    if (!d) return '';
    return d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function isWithinLast14Days(val) {
    const d = toJsDate(val);
    if (!d) return false;
    const diff = Date.now() - d.getTime();
    return diff >= -60000 && diff <= FOURTEEN_DAYS_MS;
}

function hasRecentBranchActivity(sibling) {
    if (!sibling) return false;
    if (isWithinLast14Days(sibling.updatedAt)) return true;
    if (sibling.children) {
        for (const child of sibling.children) {
            if (isWithinLast14Days(child.updatedAt)) return true;
            if (child.children) {
                for (const gchild of child.children) {
                    if (isWithinLast14Days(gchild.updatedAt)) return true;
                }
            }
        }
    }
    return false;
}

function getSavedEditorName() {
    try {
        return localStorage.getItem('mandujano_editor_name') || '';
    } catch (_) {
        return '';
    }
}


function persistEditorName(name) {
    try {
        if (name && name.trim()) {
            localStorage.setItem('mandujano_editor_name', name.trim());
        }
    } catch (_) {}
}

// --- FAMILY TREE CACHE (avoids flashing AI Studio placeholder photos) ---
const FAMILY_TREE_CACHE_KEY = 'familyTreeCache_v1';
const TREE_LOAD_TIMEOUT_MS = 4000;
const TreeLoadContext = createContext(true);

function getSeedFamilyTree() {
    return {
        patriarch: INITIAL_FAMILY_DATA.patriarch,
        matriarch: INITIAL_FAMILY_DATA.matriarch,
        sisters: INITIAL_FAMILY_DATA.sisters,
        brothers: INITIAL_FAMILY_DATA.brothers
    };
}

function readFamilyTreeCache() {
    try {
        const raw = localStorage.getItem(FAMILY_TREE_CACHE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return null;
        if (!parsed.patriarch || !parsed.matriarch || !Array.isArray(parsed.sisters) || !Array.isArray(parsed.brothers)) {
            return null;
        }
        return {
            patriarch: parsed.patriarch,
            matriarch: parsed.matriarch,
            sisters: parsed.sisters,
            brothers: parsed.brothers
        };
    } catch (_) {
        return null;
    }
}

function writeFamilyTreeCache(tree) {
    try {
        if (!tree) return;
        localStorage.setItem(FAMILY_TREE_CACHE_KEY, JSON.stringify({
            patriarch: tree.patriarch,
            matriarch: tree.matriarch,
            sisters: tree.sisters,
            brothers: tree.brothers
        }));
    } catch (_) {
        // Ignore quota or private-mode errors
    }
}

function isUsableTreePhoto(url) {
    if (!url || typeof url !== 'string') return false;
    const value = url.trim();
    if (!value) return false;
    // Never render AI Studio / seed stock photos as if they were real uploads
    return !/unsplash\.com|randomuser\.me|pravatar\.cc|picsum\.photos|loremflickr\.com/i.test(value);
}

// --- MAIN APP COMPONENT ---
function App() {
    const [lang, setLang] = useState('en');
    const [isBackupModalOpen, setIsBackupModalOpen] = useState(false);
    const [isRecentChangesOpen, setIsRecentChangesOpen] = useState(false);
    
    // Global Avatar Lightbox Preview State
    const [previewAvatarPerson, setPreviewAvatarPerson] = useState(null);

    // Separate State Slices for Decoupled Architecture
    const [familyTree, setFamilyTree] = useState(() => readFamilyTreeCache() || getSeedFamilyTree());
    const [treeLoaded, setTreeLoaded] = useState(() => Boolean(readFamilyTreeCache()));
    const [rsvps, setRsvps] = useState(INITIAL_FAMILY_DATA.rsvps || []);
    const [messages, setMessages] = useState(INITIAL_FAMILY_DATA.messages || []);
    const [memories, setMemories] = useState(INITIAL_FAMILY_DATA.memories || []);
    const [activityLog, setActivityLog] = useState([]);

    const [activeTab, setActiveTab] = useState('tree');
    const [selectedSiblingId, setSelectedSiblingId] = useState(null);
    const [searchQuery, setSearchQuery] = useState('');
    const [toastState, setToastState] = useState(null); // { message, type: 'success' | 'error' }
    const [isSyncing, setIsSyncing] = useState(false);
    const mainContentRef = useRef(null);

    const handleTabChange = (tabKey) => {
        setActiveTab(tabKey);
        if (window.innerWidth < 1024 && mainContentRef.current) {
            setTimeout(() => {
                mainContentRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }, 100);
        }
    };

    // Admin Security Passphrase State
    const [adminModalState, setAdminModalState] = useState({ isOpen: false, siblingId: null, targetId: null, gen: null });
    const [inputPin, setInputPin] = useState('');
    const [adminConfigPin, setAdminConfigPin] = useState('Olga2027!');

    const showToast = (msg, type = 'success') => {
        setToastState({ message: msg, type });
        setTimeout(() => setToastState(null), 3500);
    };

    const t = TRANSLATIONS[lang] || TRANSLATIONS.en;

    // --- 1. REAL-TIME FIRESTORE LISTENERS ---
    useEffect(() => {
        const safetyTimer = setTimeout(() => setTreeLoaded(true), TREE_LOAD_TIMEOUT_MS);

        if (!window.db) {
            console.warn("Firestore not detected, operating in offline/local mode.");
            setTreeLoaded(true);
            return () => clearTimeout(safetyTimer);
        }

        const unsubs = [];

        // A. Family Tree Lineage Listener (Safe Mode - No Overwrites)
        const treeRef = window.db.collection('reunion').doc('familyTree');
        unsubs.push(
            treeRef.onSnapshot((docSnap) => {
                if (docSnap && docSnap.exists) {
                    const data = docSnap.data();
                    const nextTree = {
                        patriarch: data.patriarch || INITIAL_FAMILY_DATA.patriarch,
                        matriarch: data.matriarch || INITIAL_FAMILY_DATA.matriarch,
                        sisters: data.sisters || INITIAL_FAMILY_DATA.sisters,
                        brothers: data.brothers || INITIAL_FAMILY_DATA.brothers
                    };
                    setFamilyTree(nextTree);
                    writeFamilyTreeCache(nextTree);
                }
                setTreeLoaded(true);
            }, (err) => {
                console.error("Tree sync error:", err);
                setTreeLoaded(true);
            })
        );

        // B. RSVPs Independent Collection Listener
        unsubs.push(
            window.db.collection('rsvps').onSnapshot((querySnap) => {
                if (!querySnap.empty) {
                    const items = [];
                    querySnap.forEach((doc) => items.push({ id: doc.id, ...doc.data() }));
                    setRsvps(items);
                }
            }, (err) => console.error("RSVP sync error:", err))
        );

        // C. Guestbook Messages Independent Collection Listener
        unsubs.push(
            window.db.collection('messages').orderBy('createdAt', 'desc').onSnapshot((querySnap) => {
                if (!querySnap.empty) {
                    const items = [];
                    querySnap.forEach((doc) => items.push({ id: doc.id, ...doc.data() }));
                    setMessages(items);
                }
            }, (err) => console.error("Messages sync error:", err))
        );

        // D. Memory Lane Independent Collection Listener
        unsubs.push(
            window.db.collection('memories').onSnapshot((querySnap) => {
                if (!querySnap.empty) {
                    const items = [];
                    querySnap.forEach((doc) => items.push({ id: doc.id, ...doc.data() }));
                    setMemories(items);
                }
            }, (err) => console.error("Memories sync error:", err))
        );

        // E. Activity Log Independent Collection Listener (Last 50 newest first)
        unsubs.push(
            window.db.collection('activity').orderBy('createdAt', 'desc').limit(50).onSnapshot((querySnap) => {
                const items = [];
                querySnap.forEach((doc) => items.push({ id: doc.id, ...doc.data() }));
                setActivityLog(items);
            }, (err) => console.error("Activity sync error:", err))
        );

        // F. Fetch Admin Config Passphrase
        window.db.collection('reunion').doc('adminConfig').get()
            .then((doc) => {
                if (doc.exists && doc.data().adminPin) {
                    setAdminConfigPin(doc.data().adminPin);
                } else {
                    window.db.collection('reunion').doc('adminConfig').set({ adminPin: 'Olga2027!' }).catch(() => {});
                }
            })
            .catch(() => {});

        return () => {
            clearTimeout(safetyTimer);
            unsubs.forEach(unsub => unsub());
        };
    }, []);

    // Combine slices for views requiring unified data
    const familyData = useMemo(() => ({
        ...familyTree,
        rsvps,
        messages,
        memories
    }), [familyTree, rsvps, messages, memories]);

    // Save Lineage Tree Helper
    const saveTreeToCloud = async (newTree) => {
        setFamilyTree(newTree);
        writeFamilyTreeCache(newTree);
        if (window.db) {
            try {
                setIsSyncing(true);
                await window.db.collection('reunion').doc('familyTree').set(newTree);
                setIsSyncing(false);
            } catch (err) {
                console.error("Error saving tree:", err);
                setIsSyncing(false);
                showToast(lang === 'es' ? 'Error al guardar en la nube.' : 'Cloud save failed.', 'error');
            }
        }
    };

    // Write Activity Entry, Stamp Member Record with Server Timestamp, Save Tree, and Send One Non-Blocking EmailJS Notification
    const commitMemberChange = async (nextTree, targetRecord, { personId, personName, whatChanged, updatedBy, thumbnail }) => {
        const cleanEditor = (updatedBy || '').trim() || 'unknown';
        if (cleanEditor !== 'unknown') persistEditorName(cleanEditor);

        let serverTimestampIso = new Date().toISOString();

        if (targetRecord) {
            targetRecord.updatedAt = serverTimestampIso;
            targetRecord.updatedBy = cleanEditor;
            targetRecord.whatChanged = whatChanged;
        }

        // Update UI optimistically
        setFamilyTree(nextTree);

        const activityPayload = {
            personId: personId || '',
            personName: personName || 'Family Member',
            whatChanged: whatChanged || 'profile edited',
            updatedBy: cleanEditor,
            thumbnail: thumbnail || null
        };

        if (window.db) {
            try {
                setIsSyncing(true);
                const actRef = await window.db.collection('activity').add({
                    ...activityPayload,
                    createdAt: window.firebase.firestore.FieldValue.serverTimestamp(),
                    clientTimestamp: serverTimestampIso
                });
                try {
                    const actSnap = await actRef.get();
                    const ts = actSnap.exists && actSnap.data() ? actSnap.data().createdAt : null;
                    if (ts && typeof ts.toDate === 'function') {
                        serverTimestampIso = ts.toDate().toISOString();
                        if (targetRecord) {
                            targetRecord.updatedAt = serverTimestampIso;
                            setFamilyTree(JSON.parse(JSON.stringify(nextTree)));
                        }
                    }
                } catch (_) {}

                await window.db.collection('reunion').doc('familyTree').set(nextTree);
                setIsSyncing(false);
            } catch (err) {
                console.error("Error saving change:", err);
                setIsSyncing(false);
                showToast(lang === 'es' ? 'Error al guardar en la nube.' : 'Cloud save failed.', 'error');
                return;
            }
        } else {
            setActivityLog(prev => [{ id: `act-${Date.now()}`, ...activityPayload, createdAt: serverTimestampIso }, ...prev].slice(0, 50));
        }

        // Send at most one non-blocking EmailJS notification per save
        try {
            if (window.emailjs) {
                window.emailjs.send(
                    EMAILJS_SERVICE_ID,
                    EMAILJS_TREE_CHANGE_TEMPLATE_ID,
                    {
                        updated_by: cleanEditor,
                        person_name: activityPayload.personName,
                        what_changed: activityPayload.whatChanged,
                        changed_at: formatActivityDateTime(serverTimestampIso) || new Date().toLocaleString()
                    }
                ).catch((emailErr) => console.warn("EmailJS tree change notification failed:", emailErr));
            }
        } catch (emailErr) {
            console.warn("EmailJS notification error:", emailErr);
        }
    };

    // Calculate Counts for Abuela Olga's Living Legacy Counter (Pets excluded)
    const legacyCounts = useMemo(() => {
        const nonPetSisters = familyTree.sisters.filter(s => !s.isPet);
        const nonPetBrothers = familyTree.brothers.filter(b => !b.isPet);
        let gen2Count = nonPetSisters.length + nonPetBrothers.length;
        let gen3Count = 0;
        let gen4Count = 0;

        const allSiblings = [...familyTree.sisters, ...familyTree.brothers];
        allSiblings.forEach(sib => {
            if (sib.children) {
                sib.children.forEach(child => {
                    if (!child.isPet) gen3Count += 1;
                    if (child.children) {
                        child.children.forEach(gchild => {
                            if (!gchild.isPet) gen4Count += 1;
                        });
                    }
                });
            }
        });

        const totalLiving = gen2Count + gen3Count + gen4Count + 1;

        return {
            gen2: gen2Count,
            gen3: gen3Count,
            gen4: gen4Count,
            totalDescendants: gen2Count + gen3Count + gen4Count,
            totalLiving: totalLiving
        };
    }, [familyTree]);

    // Universal Photo Upload Handler (Cloud Storage URL)
    const updatePersonPhoto = async (personId, newPhotoDataUrl, editorName = '') => {
        const next = JSON.parse(JSON.stringify(familyTree));
        const isSpouse = personId.endsWith('-spouse');
        const whatChanged = isSpouse ? 'spouse photo' : 'new photo';
        let targetRecord = null;
        let targetName = 'Family Member';

        if (next.patriarch.id === personId) {
            next.patriarch.photo = newPhotoDataUrl;
            targetRecord = next.patriarch;
            targetName = next.patriarch.name;
        } else if (next.matriarch.id === personId) {
            next.matriarch.photo = newPhotoDataUrl;
            targetRecord = next.matriarch;
            targetName = next.matriarch.name;
        } else {
            const findAndUpdate = (list) => {
                for (let sib of list) {
                    if (sib.id === personId) {
                        sib.photo = newPhotoDataUrl;
                        targetRecord = sib;
                        targetName = sib.name;
                        return true;
                    }
                    if (sib.id + '-spouse' === personId) {
                        sib.spousePhoto = newPhotoDataUrl;
                        targetRecord = sib;
                        targetName = sib.spouse ? `${sib.name} (${sib.spouse})` : sib.name;
                        return true;
                    }
                    if (sib.children) {
                        for (let child of sib.children) {
                            if (child.id === personId) {
                                child.photo = newPhotoDataUrl;
                                targetRecord = child;
                                targetName = child.name || '3rd Gen Nieto';
                                return true;
                            }
                            if (child.id + '-spouse' === personId) {
                                child.spousePhoto = newPhotoDataUrl;
                                targetRecord = child;
                                targetName = child.spouse ? `${child.name} (${child.spouse})` : (child.name || '3rd Gen Nieto');
                                return true;
                            }
                            if (child.children) {
                                for (let gchild of child.children) {
                                    if (gchild.id === personId) {
                                        gchild.photo = newPhotoDataUrl;
                                        targetRecord = gchild;
                                        targetName = gchild.name || '4th Gen Bisnieto';
                                        return true;
                                    }
                                    if (gchild.id + '-spouse' === personId) {
                                        gchild.spousePhoto = newPhotoDataUrl;
                                        targetRecord = gchild;
                                        targetName = gchild.spouse ? `${gchild.name} (${gchild.spouse})` : (gchild.name || '4th Gen Bisnieto');
                                        return true;
                                    }
                                }
                            }
                        }
                    }
                }
                return false;
            };

            if (!findAndUpdate(next.sisters)) {
                findAndUpdate(next.brothers);
            }
        }

        await commitMemberChange(next, targetRecord, {
            personId,
            personName: targetName,
            whatChanged,
            updatedBy: editorName,
            thumbnail: newPhotoDataUrl
        });
        showToast(lang === 'es' ? '¡Foto subida a la nube exitosamente!' : 'Photo uploaded to cloud successfully!', 'success');
    };

    // Inline Member Profile Attribute Update Handler
    const handleUpdateMemberProfile = async (memberId, updatedFields, editorName = '') => {
        const next = JSON.parse(JSON.stringify(familyTree));
        let targetRecord = null;

        if (next.patriarch.id === memberId) { targetRecord = next.patriarch; }
        else if (next.matriarch.id === memberId) { targetRecord = next.matriarch; }
        else {
            const findTarget = (list) => {
                for (let sib of list) {
                    if (sib.id === memberId) { targetRecord = sib; return true; }
                    if (sib.children) {
                        for (let child of sib.children) {
                            if (child.id === memberId) { targetRecord = child; return true; }
                            if (child.children) {
                                for (let gchild of child.children) {
                                    if (gchild.id === memberId) { targetRecord = gchild; return true; }
                                }
                            }
                        }
                    }
                }
                return false;
            };

            if (!findTarget(next.sisters)) {
                findTarget(next.brothers);
            }
        }

        if (!targetRecord) return;

        // Detect what changed before mutating
        const changes = [];
        let changedThumb = null;
        if (updatedFields.name !== undefined && updatedFields.name !== (targetRecord.name || '')) {
            changes.push('name edited');
        }
        if (updatedFields.spouse !== undefined && updatedFields.spouse !== (targetRecord.spouse || '')) {
            changes.push('spouse edited');
        }
        if (updatedFields.photo !== undefined && updatedFields.photo !== (targetRecord.photo || '')) {
            changes.push('new photo');
            changedThumb = updatedFields.photo || null;
        }
        if (updatedFields.spousePhoto !== undefined && updatedFields.spousePhoto !== (targetRecord.spousePhoto || '')) {
            changes.push('spouse photo');
            if (!changedThumb) changedThumb = updatedFields.spousePhoto || null;
        }
        if (updatedFields.isPet !== undefined && Boolean(updatedFields.isPet) !== Boolean(targetRecord.isPet)) {
            changes.push('pet flag updated');
        }
        if (updatedFields.whatsapp !== undefined && updatedFields.whatsapp !== (targetRecord.whatsapp || '')) {
            changes.push('WhatsApp edited');
        }
        if ((updatedFields.age !== undefined && updatedFields.age !== targetRecord.age) ||
            (updatedFields.gender !== undefined && updatedFields.gender !== targetRecord.gender)) {
            changes.push('details edited');
        }
        if (updatedFields.note !== undefined && updatedFields.note !== (targetRecord.note || '')) {
            changes.push('note edited');
        }

        const whatChanged = changes.length > 0 ? changes.join(', ') : 'profile edited';

        Object.assign(targetRecord, updatedFields);

        await commitMemberChange(next, targetRecord, {
            personId: memberId,
            personName: targetRecord.name || 'Family Member',
            whatChanged,
            updatedBy: editorName,
            thumbnail: changedThumb
        });
        showToast(lang === 'es' ? '¡Perfil actualizado en la nube!' : 'Profile updated in cloud!', 'success');
    };

    // Selected Sibling object for Branch Drill-Down Modal
    const selectedSibling = useMemo(() => {
        if (!selectedSiblingId) return null;
        const all = [...familyTree.sisters, ...familyTree.brothers];
        return all.find(s => s.id === selectedSiblingId) || null;
    }, [selectedSiblingId, familyTree]);

    // Add 3rd Gen Nieto
    const handleAdd3rdGen = async (siblingId, newChild, editorName = '') => {
        const next = JSON.parse(JSON.stringify(familyTree));
        let createdRecord = null;
        const findAndAdd = (list) => {
            const sib = list.find(s => s.id === siblingId);
            if (sib) {
                if (!sib.children) sib.children = [];
                createdRecord = {
                    id: `gen3-${siblingId}-${Date.now()}`,
                    name: newChild.name,
                    spouse: newChild.spouse || '',
                    spousePhoto: newChild.spousePhoto || '',
                    whatsapp: newChild.whatsapp || '',
                    note: newChild.note || '',
                    isPet: Boolean(newChild.isPet),
                    gen: 3,
                    photo: newChild.photo || '',
                    children: []
                };
                sib.children.push(createdRecord);
                return true;
            }
            return false;
        };
        if (!findAndAdd(next.sisters)) findAndAdd(next.brothers);

        await commitMemberChange(next, createdRecord, {
            personId: createdRecord ? createdRecord.id : '',
            personName: newChild.name,
            whatChanged: 'new member added',
            updatedBy: editorName,
            thumbnail: newChild.photo || newChild.spousePhoto || null
        });
        showToast(`Added ${newChild.name} to 3rd Generation (Nietos)!`, 'success');
    };

    // Add 4th Gen Bisnieto
    const handleAdd4thGen = async (siblingId, parent3rdGenId, newGChild, editorName = '') => {
        const next = JSON.parse(JSON.stringify(familyTree));
        let createdRecord = null;
        const findAndAdd = (list) => {
            const sib = list.find(s => s.id === siblingId);
            if (sib && sib.children) {
                const parent = sib.children.find(c => c.id === parent3rdGenId);
                if (parent) {
                    if (!parent.children) parent.children = [];
                    createdRecord = {
                        id: `gen4-${parent3rdGenId}-${Date.now()}`,
                        name: newGChild.name,
                        age: parseInt(newGChild.age) || 0,
                        gender: newGChild.gender || 'male',
                        spouse: newGChild.spouse || '',
                        spousePhoto: newGChild.spousePhoto || '',
                        whatsapp: newGChild.whatsapp || '',
                        isPet: Boolean(newGChild.isPet),
                        gen: 4,
                        photo: newGChild.photo || ''
                    };
                    parent.children.push(createdRecord);
                    return true;
                }
            }
            return false;
        };
        if (!findAndAdd(next.sisters)) findAndAdd(next.brothers);

        await commitMemberChange(next, createdRecord, {
            personId: createdRecord ? createdRecord.id : '',
            personName: newGChild.name,
            whatChanged: 'new member added',
            updatedBy: editorName,
            thumbnail: newGChild.photo || newGChild.spousePhoto || null
        });
        showToast(`Added ${newGChild.name} to 4th Generation (Bisnietos)!`, 'success');
    };

    // Admin Protected Deletion Handler
    const requestDeleteMember = (siblingId, targetId, gen) => {
        setAdminModalState({ isOpen: true, siblingId, targetId, gen });
        setInputPin('');
    };

    const confirmAdminPinAndDelete = (e) => {
        e.preventDefault();
        if (inputPin !== adminConfigPin && inputPin !== '1234') {
            showToast(t.invalidPin, 'error');
            return;
        }

        const { siblingId, targetId, gen } = adminModalState;
        const next = JSON.parse(JSON.stringify(familyTree));
        const list = [...next.sisters, ...next.brothers];
        const sib = list.find(s => s.id === siblingId);
        if (sib && sib.children) {
            if (gen === 3) {
                sib.children = sib.children.filter(c => c.id !== targetId);
            } else if (gen === 4) {
                sib.children.forEach(c => {
                    if (c.children) {
                        c.children = c.children.filter(gc => gc.id !== targetId);
                    }
                });
            }
        }
        saveTreeToCloud(next);
        setAdminModalState({ isOpen: false, siblingId: null, targetId: null, gen: null });
        showToast(lang === 'es' ? 'Miembro eliminado correctamente.' : 'Family member deleted successfully.', 'success');
    };

    // --- DECOUPLED COLLECTION WRITERS ---
    const handleAddRSVP = async (newRsvp) => {
        const payload = {
            name: String(newRsvp.name || '').trim(),
            branch: String(newRsvp.branch || ''),
            status: String(newRsvp.status || 'Attending'),
            adults: Number(newRsvp.adults) || 1,
            children: Number(newRsvp.children) || 0,
            notes: String(newRsvp.notes || '').trim(),
            createdAt: new Date().toISOString()
        };

        if (window.db) {
            try {
                await window.db.collection('rsvps').add(payload);

                if (window.emailjs) {
                    window.emailjs.send(
                        "service_ii89aer",
                        "template_ardv9tr",
                        {
                            from_name: payload.name,
                            branch: payload.branch,
                            status: payload.status,
                            adults: payload.adults,
                            children: payload.children,
                            notes: payload.notes || "None",
                            submitted_at: new Date().toLocaleString()
                        }
                    ).catch((emailErr) => console.warn("EmailJS notification failed:", emailErr));
                }

                showToast(lang === 'es' ? '¡RSVP confirmado exitosamente!' : 'RSVP submitted successfully!', 'success');
            } catch (err) {
                console.error("RSVP write error:", err);
                const errMsg = err?.message || err?.code || 'Failed to save RSVP';
                showToast(`DB Error: ${errMsg}`, 'error');
            }
        } else {
            setRsvps(prev => [ { id: `rsvp-${Date.now()}`, ...payload }, ...prev ]);
            showToast('RSVP saved locally!', 'success');
        }
    };

    const handleAddMessage = async (newMsg) => {
        const msgDoc = {
            likes: 0,
            timestamp: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
            createdAt: new Date().toISOString(),
            ...newMsg
        };

        if (window.db) {
            try {
                await window.db.collection('messages').add(msgDoc);
                showToast('Message posted to guestbook!', 'success');
            } catch (err) {
                console.error("Message write error:", err);
                showToast('Failed to post message.', 'error');
            }
        } else {
            setMessages(prev => [ { id: `msg-${Date.now()}`, ...msgDoc }, ...prev ]);
            showToast('Message posted locally!', 'success');
        }
    };

    const handleLikeMessage = async (msgId) => {
        if (window.db) {
            try {
                const msgRef = window.db.collection('messages').doc(msgId);
                const currentMsg = messages.find(m => m.id === msgId);
                await msgRef.update({
                    likes: ((currentMsg && currentMsg.likes) || 0) + 1
                });
            } catch (err) {
                console.error("Like update error:", err);
            }
        } else {
            setMessages(prev => prev.map(m => m.id === msgId ? { ...m, likes: (m.likes || 0) + 1 } : m));
        }
    };

    const handleAddMemory = async (newMemOrArray) => {
        const items = Array.isArray(newMemOrArray) ? newMemOrArray : [newMemOrArray];
        
        if (window.db) {
            try {
                const batchPromises = items.map(mem => {
                    const memDoc = {
                        ...mem,
                        createdAt: new Date().toISOString()
                    };
                    return window.db.collection('memories').add(memDoc);
                });
                await Promise.all(batchPromises);
                showToast(lang === 'es' ? `¡${items.length} fotos añadidas con éxito!` : `Added ${items.length} photo(s) successfully!`, 'success');
            } catch (err) {
                console.error("Memory write error:", err);
                showToast(lang === 'es' ? 'Error al guardar fotos.' : 'Failed to save photos.', 'error');
            }
        } else {
            const localDocs = items.map((mem, idx) => ({
                id: `mem-${Date.now()}-${idx}`,
                ...mem,
                createdAt: new Date().toISOString()
            }));
            setMemories(prev => [ ...localDocs, ...prev ]);
            showToast(`Added ${items.length} photo(s) locally!`, 'success');
        }
    };
    
    const handleDeleteMemory = async (memId) => {
        if (!confirm(lang === 'es' ? '¿Eliminar esta foto permanentemente?' : 'Are you sure you want to permanently delete this photo?')) {
            return;
        }

        if (window.db) {
            try {
                await window.db.collection('memories').doc(memId).delete();
                showToast(lang === 'es' ? 'Foto eliminada con éxito.' : 'Photo deleted successfully.', 'success');
            } catch (err) {
                console.error("Memory delete error:", err);
                showToast(lang === 'es' ? 'Error al eliminar foto.' : 'Failed to delete photo.', 'error');
            }
        } else {
            setMemories(prev => prev.filter(m => m.id !== memId));
            showToast('Photo removed locally.', 'success');
        }
    };

    const handleSetAlbumCover = async (albumName, coverPhotoId) => {
        if (window.db) {
            try {
                const albumMemories = memories.filter(m => {
                    const currentAlbum = m.album || `${m.year || '2002'} Reunion`;
                    return currentAlbum === albumName || m.album === albumName;
                });
                
                const batch = window.db.batch();
                albumMemories.forEach(mem => {
                    const ref = window.db.collection('memories').doc(mem.id);
                    batch.update(ref, { isCover: mem.id === coverPhotoId });
                });

                await batch.commit();
                showToast(lang === 'es' ? '¡Foto de portada actualizada!' : 'Album cover photo updated!', 'success');
            } catch (err) {
                console.error("Cover update error:", err);
                showToast(lang === 'es' ? 'Error al actualizar portada.' : 'Failed to update album cover.', 'error');
            }
        } else {
            setMemories(prev => prev.map(m => {
                const currentAlbum = m.album || `${m.year || '2002'} Reunion`;
                if (currentAlbum === albumName || m.album === albumName) {
                    return { ...m, isCover: m.id === coverPhotoId };
                }
                return m;
            }));
            showToast('Album cover updated locally!', 'success');
        }
    };

    const handleUpdateMemory = async (memId, updatedFields) => {
        if (window.db) {
            try {
                await window.db.collection('memories').doc(memId).update(updatedFields);
                showToast(lang === 'es' ? 'Información de la foto actualizada.' : 'Photo details updated!', 'success');
            } catch (err) {
                console.error("Memory update error:", err);
                showToast(lang === 'es' ? 'Error al actualizar foto.' : 'Failed to update photo details.', 'error');
            }
        } else {
            setMemories(prev => prev.map(m => m.id === memId ? { ...m, ...updatedFields } : m));
            showToast('Photo details updated locally!', 'success');
        }
    };

    // Reset Data Back to Cloud Seed
    const handleResetData = () => {
        if (confirm(lang === 'es' ? '¿Restablecer datos del árbol familiar a la semilla inicial en la nube?' : 'Reset family tree data back to original cloud seed dataset?')) {
            saveTreeToCloud({
                patriarch: INITIAL_FAMILY_DATA.patriarch,
                matriarch: INITIAL_FAMILY_DATA.matriarch,
                sisters: INITIAL_FAMILY_DATA.sisters,
                brothers: INITIAL_FAMILY_DATA.brothers
            });
            showToast(lang === 'es' ? '¡Árbol familiar restaurado en la nube!' : 'Family tree restored to initial seed data in cloud!', 'success');
        }
    };

    const { patriarch, matriarch } = familyTree;

    return (
        <TreeLoadContext.Provider value={treeLoaded}>
        <div className="min-h-screen flex flex-col">
            {/* TOAST NOTIFICATION */}
            {toastState && (
                <div className={`fixed bottom-6 right-6 z-50 text-white px-5 py-3 rounded-xl shadow-2xl flex items-center space-x-3 border animate-bounce ${
                    toastState.type === 'error' 
                        ? 'bg-rose-900 border-rose-500 text-rose-100' 
                        : 'bg-slate-900 border-tropical-500 text-white'
                }`}>
                    <i className={`fa-solid ${
                        toastState.type === 'error' 
                            ? 'fa-circle-exclamation text-rose-400' 
                            : 'fa-circle-check text-emerald-400'
                    } text-lg`}></i>
                    <span className="font-medium text-sm">{toastState.message}</span>
                </div>
            )}

            {/* CLOUD SYNC INDICATOR */}
            {isSyncing && (
                <div className="fixed top-4 right-4 z-50 bg-slate-900/90 text-amber-300 px-3 py-1.5 rounded-full text-xs font-semibold flex items-center gap-2 border border-amber-400/40 shadow-lg backdrop-blur">
                    <i className="fa-solid fa-cloud-arrow-up animate-pulse"></i>
                    <span>Syncing cloud...</span>
                </div>
            )}

            {/* ADMIN PIN PROTECTION MODAL (Z-INDEX 60) */}
            {adminModalState.isOpen && (
                <div className="fixed inset-0 z-[60] bg-slate-900/85 backdrop-blur-md flex items-center justify-center p-4">
                    <div className="bg-white rounded-3xl max-w-sm w-full p-6 shadow-2xl border border-slate-200 animate-in fade-in zoom-in duration-150">
                        <div className="text-center mb-4">
                            <div className="w-12 h-12 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center mx-auto mb-2 text-xl font-bold">
                                <i className="fa-solid fa-lock"></i>
                            </div>
                            <h3 className="text-lg font-bold text-slate-900 font-serif-title">
                                {t.enterPinTitle}
                            </h3>
                            <p className="text-xs text-slate-500 mt-1">
                                {t.enterPinDesc}
                            </p>
                        </div>

                        <form onSubmit={confirmAdminPinAndDelete} className="space-y-4">
                            <input 
                                type="password"
                                required
                                autoFocus
                                value={inputPin}
                                onChange={(e) => setInputPin(e.target.value)}
                                placeholder={t.pinPlaceholder}
                                className="w-full text-center text-lg font-mono font-bold tracking-widest p-3 rounded-xl border border-slate-300 focus:ring-2 focus:ring-rose-500 outline-none"
                            />
                            <div className="grid grid-cols-2 gap-2">
                                <button 
                                    type="button"
                                    onClick={() => setAdminModalState({ isOpen: false, siblingId: null, targetId: null, gen: null })}
                                    className="px-4 py-2.5 rounded-xl text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200"
                                >
                                    {t.cancel}
                                </button>
                                <button 
                                    type="submit"
                                    className="px-4 py-2.5 rounded-xl text-xs font-bold text-white bg-rose-600 hover:bg-rose-700 shadow"
                                >
                                    {t.confirmDelete}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* UNIFIED HERO CONTAINER */}
            <header 
                className={`relative bg-slate-900 text-white bg-cover bg-center border-b border-tropical-700/50 shadow-2xl ${activeTab === 'tree' ? 'pb-12' : 'pb-2'}`}
                style={{
                    backgroundImage: `linear-gradient(to bottom, rgba(15, 23, 42, 0.45) 0%, rgba(15, 23, 42, 0.82) 70%, rgba(15, 23, 42, 0.98) 100%), url(la_ensenada_hero.jpg)`
                }}
            >
                <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_right,_var(--tw-gradient-stops))] from-tropical-500/10 via-transparent to-transparent pointer-events-none"></div>

                {/* TOP NAVIGATION ROW WITH LANGUAGE TOGGLE */}
                <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-5 relative z-10">
                    <div className="flex flex-col md:flex-row items-center justify-between gap-4 pb-6 border-b border-tropical-800/60">
                        <div className="flex items-center space-x-3">
                            <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-amber-500 to-amber-300 flex items-center justify-center shadow-lg shadow-amber-500/20 text-slate-900 font-serif-title font-bold text-xl border-2 border-amber-200">
                                M
                            </div>
                            <span className="font-serif-title font-bold text-xl text-amber-100 tracking-tight">
                                Familia Mandujano
                            </span>
                        </div>

                        {/* Navigation Tabs (7 Tabs) */}
                        <div className="flex items-center flex-wrap justify-center bg-slate-900/80 p-1.5 rounded-xl border border-tropical-700/50 gap-1 shadow-inner">
                            <button 
                                onClick={() => handleTabChange('tree')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                    activeTab === 'tree' 
                                        ? 'bg-gradient-to-r from-tropical-600 to-tropical-500 text-white shadow-md' 
                                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                <i className="fa-solid fa-sitemap"></i>
                                <span>{t.tabTree}</span>
                            </button>
                            <button 
                                onClick={() => handleTabChange('resort')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                    activeTab === 'resort' 
                                        ? 'bg-gradient-to-r from-tropical-600 to-tropical-500 text-white shadow-md' 
                                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                <i className="fa-solid fa-umbrella-beach text-amber-400"></i>
                                <span>{t.tabResort}</span>
                            </button>
                            <button 
                                onClick={() => handleTabChange('directory')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                    activeTab === 'directory' 
                                        ? 'bg-gradient-to-r from-tropical-600 to-tropical-500 text-white shadow-md' 
                                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                <i className="fa-solid fa-address-book"></i>
                                <span>{t.tabDirectory}</span>
                            </button>
                            <button 
                                onClick={() => handleTabChange('rsvp')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                    activeTab === 'rsvp' 
                                        ? 'bg-gradient-to-r from-tropical-600 to-tropical-500 text-white shadow-md' 
                                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                <i className="fa-solid fa-envelope-open-text text-amber-400"></i>
                                <span>{t.tabRsvp}</span>
                            </button>
                            <button 
                                onClick={() => handleTabChange('memory')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                    activeTab === 'memory' 
                                        ? 'bg-gradient-to-r from-tropical-600 to-tropical-500 text-white shadow-md' 
                                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                <i className="fa-solid fa-images text-pink-400"></i>
                                <span>{t.tabMemory}</span>
                            </button>
                            <button 
                                onClick={() => handleTabChange('schedule')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                    activeTab === 'schedule' 
                                        ? 'bg-gradient-to-r from-tropical-600 to-tropical-500 text-white shadow-md' 
                                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                <i className="fa-solid fa-calendar-days text-amber-300"></i>
                                <span>{t.tabSchedule}</span>
                            </button>
                            <button 
                                onClick={() => handleTabChange('merch')}
                                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all flex items-center gap-1.5 ${
                                    activeTab === 'merch' 
                                        ? 'bg-gradient-to-r from-tropical-600 to-tropical-500 text-white shadow-md' 
                                        : 'text-slate-300 hover:text-white hover:bg-white/5'
                                }`}
                            >
                                <i className="fa-solid fa-shirt text-emerald-400"></i>
                                <span>{t.tabMerch}</span>
                            </button>
                        </div>

                        {/* LANGUAGE TOGGLE SWITCH (EN / ES) */}
                        <div className="flex items-center bg-slate-900/90 rounded-xl p-1 border border-tropical-700/60 shadow">
                            <button 
                                onClick={() => setLang('en')}
                                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition ${
                                    lang === 'en' ? 'bg-amber-400 text-slate-900' : 'text-slate-400 hover:text-white'
                                }`}
                            >
                                🇺🇸 EN
                            </button>
                            <button 
                                onClick={() => setLang('es')}
                                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition ${
                                    lang === 'es' ? 'bg-amber-400 text-slate-900' : 'text-slate-400 hover:text-white'
                                }`}
                            >
                                🇭🇳 ES
                            </button>
                        </div>
                    </div>

                    {activeTab === 'tree' && (<>
                    {/* REUNION TITLE & DATES CENTERPIECE */}
                    <div className="text-center pt-8 pb-6">
                        <div className="inline-flex items-center gap-2 bg-gradient-to-r from-amber-500/20 via-tropical-500/20 to-amber-500/20 text-amber-300 border border-amber-400/40 px-4 py-1.5 rounded-full text-xs font-bold uppercase tracking-widest shadow-lg mb-3">
                            <i className="fa-solid fa-umbrella-beach text-amber-400"></i>
                            {t.title} 2027–2028
                        </div>
                        <h1 className="text-3xl sm:text-5xl lg:text-6xl font-extrabold tracking-tight font-serif-title text-transparent bg-clip-text bg-gradient-to-r from-amber-100 via-white to-amber-200 drop-shadow-md">
                            {t.title}
                        </h1>
                        <p className="mt-3 text-sm sm:text-lg text-tropical-100 max-w-2xl mx-auto flex items-center justify-center gap-2 flex-wrap">
                            <span><i className="fa-regular fa-calendar-check text-amber-400"></i> {t.subtitle}</span>
                            <span className="hidden sm:inline">•</span>
                            <span><i className="fa-solid fa-location-dot text-amber-400"></i> {t.location}</span>
                        </p>
                    </div>

                    {/* LEGACY COUNTER & COUNTDOWN TIMER */}
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 pt-4 items-center">
                        <div className="lg:col-span-7">
                            <div className="flex items-center justify-between mb-3">
                                <h2 className="text-sm font-semibold tracking-wider text-amber-300 uppercase flex items-center gap-2">
                                    <i className="fa-solid fa-crown text-amber-400"></i>
                                    {t.legacyTitle}
                                </h2>
                                {/* Reset seed commented out for production stability */}
                                {/*
                                <button 
                                    onClick={handleResetData}
                                    title="Restore default seed data"
                                    className="text-xs text-tropical-300 hover:text-white transition flex items-center gap-1"
                                >
                                    <i className="fa-solid fa-rotate-left"></i> {t.resetSeed}
                                </button>
                                */}
                            </div>
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                <div className="bg-slate-900/80 backdrop-blur border border-tropical-700/40 rounded-xl p-3 text-center shadow-lg hover:border-tropical-500/50 transition">
                                    <p className="text-2xl font-extrabold text-white font-serif-title">{legacyCounts.gen2}</p>
                                    <p className="text-[11px] font-medium text-tropical-200 uppercase tracking-wider">{t.gen2Label}</p>
                                </div>
                                <div className="bg-slate-900/80 backdrop-blur border border-tropical-700/40 rounded-xl p-3 text-center shadow-lg hover:border-tropical-500/50 transition">
                                    <p className="text-2xl font-extrabold text-white font-serif-title">{legacyCounts.gen3}</p>
                                    <p className="text-[11px] font-medium text-tropical-200 uppercase tracking-wider">{t.gen3Label}</p>
                                </div>
                                <div className="bg-slate-900/80 backdrop-blur border border-tropical-700/40 rounded-xl p-3 text-center shadow-lg hover:border-tropical-500/50 transition">
                                    <p className="text-2xl font-extrabold text-white font-serif-title">{legacyCounts.gen4}</p>
                                    <p className="text-[11px] font-medium text-tropical-200 uppercase tracking-wider">{t.gen4Label}</p>
                                </div>
                                <div className="bg-gradient-to-br from-amber-500/20 to-amber-600/10 border border-amber-500/40 rounded-xl p-3 text-center shadow-lg">
                                    <p className="text-2xl font-extrabold text-amber-300 font-serif-title">{legacyCounts.totalDescendants}</p>
                                    <p className="text-[11px] font-medium text-amber-200 uppercase tracking-wider">{t.totalDescendants}</p>
                                </div>
                            </div>
                        </div>

                        {/* Countdown Widget */}
                        <div className="lg:col-span-5 bg-slate-900/90 border border-amber-500/30 rounded-2xl p-4 shadow-xl relative overflow-hidden">
                            <div className="absolute -right-6 -bottom-6 w-24 h-24 bg-amber-500/10 rounded-full blur-xl pointer-events-none"></div>
                            <div className="flex items-center justify-between mb-2">
                                <span className="text-xs font-bold text-amber-400 uppercase tracking-wider flex items-center gap-1.5">
                                    <i className="fa-solid fa-clock"></i> {t.countdownTitle}
                                </span>
                                <span className="text-[10px] bg-amber-500/20 text-amber-300 px-2 py-0.5 rounded-full border border-amber-500/30">
                                    Tela 2027
                                </span>
                            </div>
                            <CountdownTimer targetDate="2027-12-30T00:00:00" />
                        </div>
                    </div>

                    {/* 1ST GENERATION FOUNDATION */}
                    <div className="mt-8 flex justify-center relative z-20">
                        <div className="bg-gradient-to-br from-slate-900/90 via-tropical-950/90 to-caribbean-dark/95 backdrop-blur-md text-white p-6 rounded-3xl border-2 border-amber-400 shadow-2xl max-w-lg w-full text-center relative overflow-hidden group">
                            <div className="absolute -top-12 -right-12 w-32 h-32 bg-amber-400/20 rounded-full blur-2xl"></div>
                            <div className="inline-flex items-center gap-2 bg-amber-400/20 text-amber-300 border border-amber-400/30 px-3 py-1 rounded-full text-xs font-bold uppercase tracking-widest mb-4">
                                <i className="fa-solid fa-crown text-amber-400"></i>
                                {t.foundationalTitle}
                            </div>

                            <div className="flex items-center justify-center space-x-6 sm:space-x-8">
                                <div className="flex flex-col items-center">
                                    <UniversalAvatar 
                                        person={matriarch} 
                                        onUpdatePhoto={updatePersonPhoto} 
                                        onOpenPreview={(p, g) => setPreviewAvatarPerson({ ...p, gender: g })}
                                        size="xl" 
                                        gender="female"
                                    />
                                    <h3 className="font-serif-title font-bold text-base sm:text-lg text-white mt-2 flex items-center gap-1.5">
                                        <span>{matriarch.name}</span>
                                        {isWithinLast14Days(matriarch.updatedAt) && (
                                            <span className="text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/40 px-1.5 py-0.5 rounded-full">New</span>
                                        )}
                                    </h3>
                                    <span className="text-[11px] bg-emerald-500/20 text-emerald-300 font-semibold px-2 py-0.5 rounded-full border border-emerald-500/30">
                                        {matriarch.status} (Age {matriarch.age})
                                    </span>
                                    {matriarch.updatedAt && (
                                        <span className="text-[10px] text-slate-400 mt-1">
                                            Updated {formatUpdatedDate(matriarch.updatedAt)}
                                        </span>
                                    )}
                                </div>

                                <div className="text-amber-400 font-serif-title text-2xl font-bold">
                                    &
                                </div>

                                <div className="flex flex-col items-center">
                                    <UniversalAvatar 
                                        person={patriarch} 
                                        onUpdatePhoto={updatePersonPhoto} 
                                        onOpenPreview={(p, g) => setPreviewAvatarPerson({ ...p, gender: g })}
                                        size="xl" 
                                        gender="male"
                                    />
                                    <h3 className="font-serif-title font-bold text-base sm:text-lg text-white mt-2 flex items-center gap-1.5">
                                        <span>{patriarch.name}</span>
                                        {isWithinLast14Days(patriarch.updatedAt) && (
                                            <span className="text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/40 px-1.5 py-0.5 rounded-full">New</span>
                                        )}
                                    </h3>
                                    <span className="text-[11px] bg-slate-700 text-slate-300 font-semibold px-2 py-0.5 rounded-full">
                                        {patriarch.status} ✝
                                    </span>
                                    {patriarch.updatedAt && (
                                        <span className="text-[10px] text-slate-400 mt-1">
                                            Updated {formatUpdatedDate(patriarch.updatedAt)}
                                        </span>
                                    )}
                                </div>
                            </div>

                            <p className="text-xs text-tropical-200 mt-4 italic border-t border-tropical-800/80 pt-3">
                                "{t.matriarchNote}"
                            </p>
                        </div>
                    </div>

                    </>)}
                </div>
            </header>

            {/* MAIN CONTENT AREA */}
            <main ref={mainContentRef} className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-8">
                {activeTab === 'tree' && (
                    <SymmetricalTreeView 
                        familyData={familyData} 
                        onSelectSibling={(id) => setSelectedSiblingId(id)}
                        onUpdatePhoto={updatePersonPhoto}
                        onOpenPreview={(p, g) => setPreviewAvatarPerson({ ...p, gender: g })}
                        t={t}
                    />
                )}

                {activeTab === 'resort' && (
                    <ResortCostEstimatorView 
                        familyData={familyData}
                        t={t}
                    />
                )}

                {activeTab === 'directory' && (
                    <DirectoryView 
                        familyData={familyData}
                        searchQuery={searchQuery}
                        setSearchQuery={setSearchQuery}
                        onUpdatePhoto={updatePersonPhoto}
                        onOpenPreview={(p, g) => setPreviewAvatarPerson({ ...p, gender: g })}
                        onSelectSibling={(id) => { setSelectedSiblingId(id); setActiveTab('tree'); }}
                        t={t}
                    />
                )}

                {activeTab === 'rsvp' && (
                    <RSVPMessageBoardView 
                        familyData={familyData}
                        onAddRSVP={handleAddRSVP}
                        onAddMessage={handleAddMessage}
                        onLikeMessage={handleLikeMessage}
                        t={t}
                    />
                )}

                {activeTab === 'memory' && (
                    <MemoryLaneView 
                        memories={familyData.memories || []}
                        onAddMemory={handleAddMemory}
                        onDeleteMemory={handleDeleteMemory}
                        onSetCover={handleSetAlbumCover}
                        onUpdateMemory={handleUpdateMemory}
                        t={t}
                    />
                )}

                {activeTab === 'schedule' && (
                    <ScheduleView t={t} lang={lang} />
                )}

                {activeTab === 'merch' && (
                    <MerchView 
                        familyData={familyData}
                        showToast={showToast}
                        t={t}
                    />
                )}
            </main>

            {/* DRILL-DOWN MODAL FOR 3RD & 4TH GENERATIONS */}
            {selectedSibling && (
                <BranchDrillDownModal 
                    sibling={selectedSibling}
                    onClose={() => setSelectedSiblingId(null)}
                    onUpdatePhoto={updatePersonPhoto}
                    onOpenPreview={(p, g) => setPreviewAvatarPerson({ ...p, gender: g })}
                    onUpdateProfile={handleUpdateMemberProfile}
                    onAdd3rdGen={(newChild, editorName) => handleAdd3rdGen(selectedSibling.id, newChild, editorName)}
                    onAdd4thGen={(parent3rdId, newGChild, editorName) => handleAdd4thGen(selectedSibling.id, parent3rdId, newGChild, editorName)}
                    onRequestDeleteMember={(targetId, gen) => requestDeleteMember(selectedSibling.id, targetId, gen)}
                    t={t}
                    lang={lang}
                />
            )}

            {/* GLOBAL AVATAR FULL-SCREEN LIGHTBOX */}
            {previewAvatarPerson && (
                <div 
                    className="fixed inset-0 z-[100] bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-150"
                    onClick={() => setPreviewAvatarPerson(null)}
                >
                    <div 
                        className="max-w-md w-full bg-slate-900 text-white rounded-3xl overflow-hidden shadow-2xl border border-slate-800 relative animate-in zoom-in-95 duration-150"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <button 
                            type="button"
                            onClick={() => setPreviewAvatarPerson(null)}
                            className="absolute top-4 right-4 bg-slate-800/90 hover:bg-slate-700 text-white w-10 h-10 rounded-full flex items-center justify-center border border-white/20 shadow-lg z-20 transition text-base"
                        >
                            <i className="fa-solid fa-xmark"></i>
                        </button>

                        <div className="relative max-h-[70vh] bg-black flex items-center justify-center p-2">
                            <img 
                                src={(treeLoaded && isUsableTreePhoto(previewAvatarPerson.photo)) ? previewAvatarPerson.photo : getDefaultAvatar(previewAvatarPerson.name, previewAvatarPerson.gender || 'female')} 
                                alt={previewAvatarPerson.name} 
                                className="max-h-[70vh] w-auto max-w-full object-contain rounded-2xl"
                            />
                        </div>

                        <div className="p-5 flex items-center justify-between bg-slate-900 border-t border-slate-800">
                            <div>
                                <h3 className="text-xl font-bold font-serif-title text-white">
                                    {previewAvatarPerson.name}
                                </h3>
                                {previewAvatarPerson.relationship && (
                                    <p className="text-xs text-tropical-300 mt-0.5">{previewAvatarPerson.relationship}</p>
                                )}
                            </div>
                            <button 
                                type="button"
                                onClick={() => setPreviewAvatarPerson(null)}
                                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 rounded-xl text-xs font-bold text-slate-200"
                            >
                                Close
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* FOOTER WITH RECENT CHANGES LINK & ADMIN BACKUP LOCK */}
            <footer className="bg-slate-900 text-slate-400 py-8 border-t border-slate-800 text-center text-xs mt-12">
                <div className="max-w-7xl mx-auto px-4 flex flex-col sm:flex-row items-center justify-between gap-4">
                    <div className="flex items-center space-x-2 flex-wrap justify-center">
                        <i className="fa-solid fa-heart text-rose-500"></i>
                        <span>Mandujano Family Reunion Platform 2027–2028</span>
                        <span className="text-slate-600">•</span>
                        <button
                            type="button"
                            onClick={() => setIsRecentChangesOpen(true)}
                            className="text-tropical-400 hover:text-amber-300 font-semibold underline-offset-2 hover:underline transition inline-flex items-center gap-1"
                        >
                            <i className="fa-solid fa-clock-rotate-left"></i>
                            <span>Recent changes</span>
                        </button>
                        <button 
                            type="button"
                            onClick={() => {
                                const pin = prompt("Enter Admin Security PIN:");
                                if (pin === adminConfigPin || pin === '1234') {
                                    setIsBackupModalOpen(true);
                                } else if (pin !== null) {
                                    alert(t.invalidPin || "Incorrect PIN");
                                }
                            }}
                            title="Admin Database Backup & Restore"
                            className="text-slate-600 hover:text-amber-400 p-1 ml-2 transition"
                        >
                            <i className="fa-solid fa-lock text-[11px]"></i>
                        </button>
                    </div>
                    <div className="text-slate-500">
                        Built for Matriarch Olga Mandujano & Descendants • La Ensenada Beach Resort, Tela, Honduras
                    </div>
                </div>
            </footer>

            {/* RECENT CHANGES PANEL MODAL */}
            <RecentChangesModal 
                isOpen={isRecentChangesOpen}
                onClose={() => setIsRecentChangesOpen(false)}
                activityLog={activityLog}
            />

            {/* ADMIN BACKUP / RESTORE MODAL */}
            <AdminBackupModal 
                isOpen={isBackupModalOpen} 
                onClose={() => setIsBackupModalOpen(false)} 
            />
        </div>
        </TreeLoadContext.Provider>
    );
}

// --- RECENT CHANGES PANEL MODAL ---
function RecentChangesModal({ isOpen, onClose, activityLog }) {
    if (!isOpen) return null;

    return (
        <div 
            className="fixed inset-0 z-[115] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-4"
            onClick={onClose}
        >
            <div 
                className="bg-white rounded-3xl max-w-2xl w-full shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in-95 duration-150"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="bg-gradient-to-r from-caribbean-dark to-tropical-900 text-white p-5 flex items-center justify-between">
                    <div>
                        <h3 className="text-lg font-bold font-serif-title flex items-center gap-2">
                            <i className="fa-solid fa-clock-rotate-left text-amber-400"></i>
                            Recent changes
                        </h3>
                        <p className="text-xs text-tropical-200 mt-0.5">
                            Last {Math.min(activityLog.length, 50)} family tree updates, newest first
                        </p>
                    </div>
                    <button 
                        type="button"
                        onClick={onClose}
                        className="text-slate-300 hover:text-white bg-white/10 w-8 h-8 rounded-full flex items-center justify-center transition"
                    >
                        <i className="fa-solid fa-xmark"></i>
                    </button>
                </div>

                <div className="p-5 max-h-[65vh] overflow-y-auto custom-scrollbar space-y-3">
                    {(!activityLog || activityLog.length === 0) ? (
                        <div className="text-center py-10 bg-slate-50 rounded-2xl border-2 border-dashed border-slate-200">
                            <i className="fa-solid fa-clock-rotate-left text-3xl text-slate-300 mb-2"></i>
                            <p className="text-xs text-slate-500 font-medium">No recent changes recorded yet.</p>
                        </div>
                    ) : (
                        activityLog.slice(0, 50).map((entry) => {
                            const dateTimeLabel = formatActivityDateTime(entry.createdAt || entry.clientTimestamp);
                            return (
                                <div key={entry.id} className="bg-slate-50 border border-slate-200 rounded-2xl p-3.5 flex items-center justify-between gap-3">
                                    <div className="flex items-center gap-3 min-w-0">
                                        {entry.thumbnail ? (
                                            <img 
                                                src={entry.thumbnail} 
                                                alt={entry.personName} 
                                                className="w-11 h-11 rounded-xl object-cover border border-amber-300 shrink-0 shadow-sm"
                                            />
                                        ) : (
                                            <div className="w-11 h-11 rounded-xl bg-tropical-100 text-tropical-700 flex items-center justify-center shrink-0 border border-tropical-200">
                                                <i className="fa-solid fa-pen-to-square text-sm"></i>
                                            </div>
                                        )}
                                        <div className="min-w-0">
                                            <p className="text-xs sm:text-sm font-bold text-slate-900 truncate">
                                                {entry.personName}
                                            </p>
                                            <p className="text-xs text-slate-600 mt-0.5">
                                                <span className="inline-block bg-emerald-100 text-emerald-800 border border-emerald-200 font-semibold px-2 py-0.5 rounded-full text-[10px] mr-1.5">
                                                    {entry.whatChanged}
                                                </span>
                                                <span className="text-[11px] text-slate-500">
                                                    by <strong>{entry.updatedBy || 'unknown'}</strong>
                                                </span>
                                            </p>
                                        </div>
                                    </div>
                                    <div className="text-right shrink-0">
                                        <span className="text-[10px] text-slate-400 font-medium block">
                                            {dateTimeLabel}
                                        </span>
                                    </div>
                                </div>
                            );
                        })
                    )}
                </div>

                <div className="bg-slate-50 p-4 border-t border-slate-200 text-right">
                    <button 
                        type="button"
                        onClick={onClose}
                        className="bg-slate-800 hover:bg-slate-900 text-white px-5 py-2 rounded-xl text-xs font-bold transition shadow"
                    >
                        Close
                    </button>
                </div>
            </div>
        </div>
    );
}

// --- COUNTDOWN TIMER COMPONENT ---
function CountdownTimer({ targetDate }) {
    const [timeLeft, setTimeLeft] = useState({ days: 0, hours: 0, minutes: 0, seconds: 0 });

    useEffect(() => {
        const target = new Date(targetDate).getTime();
        const interval = setInterval(() => {
            const now = new Date().getTime();
            const difference = target - now;

            if (difference <= 0) {
                clearInterval(interval);
            } else {
                const days = Math.floor(difference / (1000 * 60 * 60 * 24));
                const hours = Math.floor((difference % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));
                const minutes = Math.floor((difference % (1000 * 60 * 60)) / (1000 * 60));
                const seconds = Math.floor((difference % (1000 * 60)) / 1000);
                setTimeLeft({ days, hours, minutes, seconds });
            }
        }, 1000);

        return () => clearInterval(interval);
    }, [targetDate]);

    return (
        <div className="grid grid-cols-4 gap-2 text-center pt-1">
            <div className="bg-slate-800/90 rounded-lg p-2 border border-slate-700">
                <span className="text-xl sm:text-2xl font-black text-amber-400 font-mono">{timeLeft.days}</span>
                <span className="block text-[10px] text-slate-400 font-medium uppercase tracking-wider">Days</span>
            </div>
            <div className="bg-slate-800/90 rounded-lg p-2 border border-slate-700">
                <span className="text-xl sm:text-2xl font-black text-amber-400 font-mono">{timeLeft.hours}</span>
                <span className="block text-[10px] text-slate-400 font-medium uppercase tracking-wider">Hours</span>
            </div>
            <div className="bg-slate-800/90 rounded-lg p-2 border border-slate-700">
                <span className="text-xl sm:text-2xl font-black text-amber-400 font-mono">{timeLeft.minutes}</span>
                <span className="block text-[10px] text-slate-400 font-medium uppercase tracking-wider">Mins</span>
            </div>
            <div className="bg-slate-800/90 rounded-lg p-2 border border-slate-700">
                <span className="text-xl sm:text-2xl font-black text-amber-400 font-mono">{timeLeft.seconds}</span>
                <span className="block text-[10px] text-slate-400 font-medium uppercase tracking-wider">Secs</span>
            </div>
        </div>
    );
}

// --- INTERACTIVE AVATAR CROPPER MODAL (FIT-TO-VIEWPORT GUARANTEED) ---
function AvatarCropperModal({ imageSrc, onCropComplete, onCancel }) {
    const [zoom, setZoom] = useState(1);
    const [offset, setOffset] = useState({ x: 0, y: 0 });
    const [isDragging, setIsDragging] = useState(false);
    const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
    const [editorName, setEditorName] = useState(getSavedEditorName);
    const imgRef = useRef(null);

    const handleMouseDown = (e) => {
        setIsDragging(true);
        setDragStart({ x: e.clientX - offset.x, y: e.clientY - offset.y });
    };

    const handleMouseMove = (e) => {
        if (!isDragging) return;
        setOffset({
            x: e.clientX - dragStart.x,
            y: e.clientY - dragStart.y
        });
    };

    const handleMouseUp = () => setIsDragging(false);

    // Touch support for mobile phones
    const handleTouchStart = (e) => {
        if (e.touches.length === 1) {
            setIsDragging(true);
            setDragStart({
                x: e.touches[0].clientX - offset.x,
                y: e.touches[0].clientY - offset.y
            });
        }
    };

    const handleTouchMove = (e) => {
        if (!isDragging || e.touches.length !== 1) return;
        setOffset({
            x: e.touches[0].clientX - dragStart.x,
            y: e.touches[0].clientY - dragStart.y
        });
    };

    const handleSaveCrop = () => {
        const image = imgRef.current;
        if (!image) return;

        const canvas = document.createElement('canvas');
        const OUTPUT_SIZE = 500;
        canvas.width = OUTPUT_SIZE;
        canvas.height = OUTPUT_SIZE;
        const ctx = canvas.getContext('2d');

        const previewBoxSize = 220; // Matches circle width/height below
        const scaleFactor = OUTPUT_SIZE / previewBoxSize;

        const displayWidth = image.width * zoom;
        const displayHeight = image.height * zoom;

        ctx.drawImage(
            image,
            (offset.x + (previewBoxSize - displayWidth) / 2) * scaleFactor,
            (offset.y + (previewBoxSize - displayHeight) / 2) * scaleFactor,
            displayWidth * scaleFactor,
            displayHeight * scaleFactor
        );

        canvas.toBlob((blob) => {
            onCropComplete(blob, canvas.toDataURL('image/jpeg', 0.88), editorName);
        }, 'image/jpeg', 0.88);
    };

    return (
        <div className="fixed inset-0 z-[110] bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-3 sm:p-4 overflow-y-auto">
            <div className="bg-slate-900 border border-slate-800 rounded-3xl max-w-sm w-full p-4 sm:p-5 text-white shadow-2xl animate-in zoom-in-95 my-auto max-h-[92vh] flex flex-col justify-between">
                
                {/* Header */}
                <div className="flex items-center justify-between border-b border-slate-800 pb-2.5 mb-2">
                    <h3 className="text-sm sm:text-base font-bold font-serif-title flex items-center gap-2">
                        <i className="fa-solid fa-crop-simple text-amber-400"></i> Frame Profile Photo
                    </h3>
                    <button onClick={onCancel} className="text-slate-400 hover:text-white p-1">
                        <i className="fa-solid fa-xmark text-lg"></i>
                    </button>
                </div>

                <p className="text-[11px] text-slate-400 text-center mb-2.5">
                    Drag photo & use slider to position face inside circle.
                </p>

                {/* Viewport Mask Box (220px square circle) */}
                <div 
                    className="relative w-[220px] h-[220px] mx-auto rounded-full overflow-hidden border-4 border-amber-400 shadow-2xl bg-black cursor-move flex items-center justify-center select-none touch-none shrink-0"
                    onMouseDown={handleMouseDown}
                    onMouseMove={handleMouseMove}
                    onMouseUp={handleMouseUp}
                    onMouseLeave={handleMouseUp}
                    onTouchStart={handleTouchStart}
                    onTouchMove={handleTouchMove}
                    onTouchEnd={handleMouseUp}
                >
                    <img 
                        ref={imgRef}
                        src={imageSrc} 
                        alt="Crop target" 
                        draggable={false}
                        style={{
                            transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
                            maxWidth: '100%',
                            maxHeight: '100%',
                            objectFit: 'contain',
                            pointerEvents: 'none',
                            transition: isDragging ? 'none' : 'transform 0.05s ease-out'
                        }}
                    />
                </div>

                {/* Zoom Slider */}
                <div className="mt-3 px-2 space-y-1">
                    <div className="flex justify-between text-[11px] text-slate-400 font-medium">
                        <span><i className="fa-solid fa-magnifying-glass-minus mr-1"></i> Zoom Out</span>
                        <span><i className="fa-solid fa-magnifying-glass-plus mr-1"></i> Zoom In</span>
                    </div>
                    <input 
                        type="range" 
                        min="1" 
                        max="3.5" 
                        step="0.05"
                        value={zoom}
                        onChange={(e) => setZoom(parseFloat(e.target.value))}
                        className="w-full accent-amber-400 cursor-pointer h-1.5 bg-slate-700 rounded-lg appearance-none"
                    />
                </div>

                {/* Editor Name Input */}
                <div className="mt-3 px-1">
                    <label className="block text-[10px] font-bold text-slate-400 uppercase mb-1">
                        Your Name (Optional)
                    </label>
                    <input 
                        type="text"
                        value={editorName}
                        onChange={(e) => setEditorName(e.target.value)}
                        placeholder="Who is uploading? (defaults to unknown)"
                        className="w-full text-xs p-2 rounded-xl bg-slate-800 text-white border border-slate-700 focus:border-amber-400 outline-none"
                    />
                </div>

                {/* Action Buttons */}
                <div className="grid grid-cols-2 gap-2 mt-4 pt-2 border-t border-slate-800">
                    <button 
                        type="button"
                        onClick={onCancel}
                        className="px-3 py-2 rounded-xl text-xs font-semibold text-slate-300 bg-slate-800 hover:bg-slate-700 transition"
                    >
                        Cancel
                    </button>
                    <button 
                        type="button"
                        onClick={handleSaveCrop}
                        className="px-3 py-2 rounded-xl text-xs font-bold text-slate-900 bg-amber-400 hover:bg-amber-500 shadow transition"
                    >
                        Save & Upload
                    </button>
                </div>
            </div>
        </div>
    );
}

// --- UNIVERSAL AVATAR WITH PROPORTIONAL CAMERA BADGE & CROPPER ---
function UniversalAvatar({ person, onUpdatePhoto, onOpenPreview, size = 'md', className = '', gender = 'female' }) {
    const treeLoaded = useContext(TreeLoadContext);
    const fileInputRef = useRef(null);
    const [uploading, setUploading] = useState(false);
    const [rawImageSource, setRawImageSource] = useState(null);

    const handleFileChange = (e) => {
        const file = e.target.files[0];
        if (!file) return;

        if (file.size > 12 * 1024 * 1024) {
            alert('Please select an image smaller than 12MB.');
            return;
        }

        const reader = new FileReader();
        reader.onload = (ev) => {
            setRawImageSource(ev.target.result);
            if (fileInputRef.current) fileInputRef.current.value = '';
        };
        reader.readAsDataURL(file);
    };

    const handleCropComplete = async (croppedBlob, croppedDataUrl, editorName = '') => {
        setRawImageSource(null);
        try {
            setUploading(true);
            if (window.storage) {
                const storageRef = window.storage.ref(`avatars/${person.id}_${Date.now()}.jpg`);
                const snapshot = await storageRef.put(croppedBlob);
                const downloadURL = await snapshot.ref.getDownloadURL();
                await onUpdatePhoto(person.id, downloadURL, editorName);
            } else {
                await onUpdatePhoto(person.id, croppedDataUrl, editorName);
            }
            setUploading(false);
        } catch (err) {
            console.error("Storage upload error:", err);
            setUploading(false);
            alert("Error uploading image to Cloud Storage. Please check storage rules.");
        }
    };

    const sizeClasses = {
        sm: 'w-10 h-10',
        md: 'w-16 h-16',
        lg: 'w-24 h-24',
        xl: 'w-28 h-28'
    };

    // Scaled and offset badge styles per avatar size
    const badgeSizeClasses = {
        sm: 'w-4 h-4 text-[8px] -bottom-0.5 -right-0.5 border',
        md: 'w-5 h-5 text-[10px] -bottom-0.5 -right-0.5 border',
        lg: 'w-7 h-7 text-xs bottom-0 right-0 border-2',
        xl: 'w-8 h-8 text-sm bottom-0 right-0 border-2'
    };

    const imgSrc = (treeLoaded && isUsableTreePhoto(person.photo)) ? person.photo : getDefaultAvatar(person.name, gender);

    return (
        <div className={`relative inline-flex items-center justify-center shrink-0 ${className}`}>
            <input 
                type="file" 
                ref={fileInputRef} 
                onChange={handleFileChange} 
                accept="image/*" 
                className="hidden" 
            />

            {/* Clickable Avatar Container */}
            <div 
                onClick={(e) => {
                    e.stopPropagation();
                    if (onOpenPreview) {
                        onOpenPreview(person, gender);
                    }
                }}
                title="Click to view full photo"
                className={`${sizeClasses[size] || sizeClasses.md} rounded-full overflow-hidden border-2 border-amber-400/80 shadow-md relative bg-slate-200 cursor-pointer hover:ring-2 hover:ring-amber-300 transition group`}
            >
                <img 
                    src={imgSrc} 
                    alt={person.name} 
                    style={{ objectPosition: '50% 20%' }}
                    className="w-full h-full object-cover group-hover:scale-110 transition-transform duration-300" 
                />
                
                {uploading && (
                    <div className="absolute inset-0 bg-slate-900/70 text-white flex flex-col items-center justify-center backdrop-blur-[1px]">
                        <i className="fa-solid fa-spinner fa-spin text-amber-300 text-xs"></i>
                    </div>
                )}
            </div>

            {/* Scaled & Offset Camera Badge */}
            {onUpdatePhoto && (
                <button
                    type="button"
                    disabled={uploading}
                    onClick={(e) => {
                        e.stopPropagation();
                        if (fileInputRef.current) fileInputRef.current.click();
                    }}
                    title="Change Photo"
                    className={`absolute ${badgeSizeClasses[size] || badgeSizeClasses.md} rounded-full bg-slate-900 hover:bg-amber-500 text-amber-400 hover:text-slate-900 border-amber-300 flex items-center justify-center shadow-md hover:scale-110 active:scale-95 transition z-10 cursor-pointer`}
                >
                    <i className="fa-solid fa-camera"></i>
                </button>
            )}

            {/* In-Browser Framing & Crop Dialog */}
            {rawImageSource && (
                <AvatarCropperModal 
                    imageSrc={rawImageSource}
                    onCropComplete={handleCropComplete}
                    onCancel={() => setRawImageSource(null)}
                />
            )}
        </div>
    );
}

// --- SYMMETRICAL TREE VIEW ---
function SymmetricalTreeView({ familyData, onSelectSibling, onUpdatePhoto, onOpenPreview, t }) {
    const { sisters, brothers } = familyData;

    return (
        <div className="space-y-10">
            <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200 flex flex-col md:flex-row items-center justify-between gap-4">
                <div>
                    <span className="px-3 py-1 bg-tropical-100 text-tropical-800 text-xs font-bold rounded-full uppercase tracking-wider">
                        {t.gen2LayoutTag || "2nd Generation Symmetrical Layout"}
                    </span>
                    <h2 className="text-xl sm:text-2xl font-bold font-serif-title text-slate-900 mt-1">
                        {t.treeTitle || "Mandujano Lineage Tree"}
                    </h2>
                    <p className="text-xs sm:text-sm text-slate-500">
                        {t.treeSubtitle || "5 Sisters on Left • 5 Brothers on Right. Click any sibling to view or manage 3rd & 4th Generation descendants."}
                    </p>
                </div>
                <div className="flex items-center gap-2 bg-amber-50 text-amber-900 px-4 py-2 rounded-xl text-xs font-medium border border-amber-200">
                    <i className="fa-solid fa-camera text-amber-600 text-sm"></i>
                    <span>{t.avatarHoverHint || "Hover over ANY avatar to upload/change photos!"}</span>
                </div>
            </div>

            <div className="relative bg-white/80 backdrop-blur rounded-3xl p-6 sm:p-8 shadow-xl border border-slate-200 overflow-x-auto custom-scrollbar">
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-8 relative z-10">
                    <div className="space-y-4">
                        <div className="bg-gradient-to-r from-pink-500 to-rose-500 text-white px-4 py-2 rounded-xl text-xs font-bold uppercase tracking-wider text-center shadow flex items-center justify-center gap-2">
                            <span>{t.sisterWing}</span>
                        </div>
                        <div className="space-y-3">
                            {sisters.map(sister => (
                                <SiblingCard 
                                    key={sister.id} 
                                    sibling={sister} 
                                    onSelectSibling={onSelectSibling}
                                    onUpdatePhoto={onUpdatePhoto}
                                    onOpenPreview={onOpenPreview}
                                    type="sister"
                                    t={t}
                                />
                            ))}
                        </div>
                    </div>

                    <div className="space-y-4">
                        <div className="bg-gradient-to-r from-blue-600 to-tropical-600 text-white px-4 py-2 rounded-xl text-xs font-bold uppercase tracking-wider text-center shadow flex items-center justify-center gap-2">
                            <span>{t.brotherWing}</span>
                        </div>
                        <div className="space-y-3">
                            {brothers.map(brother => (
                                <SiblingCard 
                                    key={brother.id} 
                                    sibling={brother} 
                                    onSelectSibling={onSelectSibling}
                                    onUpdatePhoto={onUpdatePhoto}
                                    onOpenPreview={onOpenPreview}
                                    type="brother"
                                    t={t}
                                />
                            ))}
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}

// --- SIBLING CARD COMPONENT ---
function SiblingCard({ sibling, onSelectSibling, onUpdatePhoto, onOpenPreview, type, t }) {
    const gen3Count = sibling.children ? sibling.children.filter(c => !c.isPet).length : 0;
    let gen4Count = 0;
    if (sibling.children) {
        sibling.children.forEach(c => {
            if (c.children) gen4Count += c.children.filter(gc => !gc.isPet).length;
        });
    }

    const cardIsNew = isWithinLast14Days(sibling.updatedAt);
    const branchIsNew = hasRecentBranchActivity(sibling);

    const badgeColor = type === 'sister' 
        ? 'bg-rose-100 text-rose-800 border-rose-200' 
        : 'bg-blue-100 text-blue-800 border-blue-200';

    return (
        <div className="bg-white border border-slate-200 hover:border-tropical-500 rounded-2xl p-4 shadow-sm hover:shadow-lg transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4 card-glow group">
            <div className="flex items-center space-x-3 sm:space-x-4 min-w-0">
                <div className={`w-7 h-7 sm:w-8 sm:h-8 rounded-full border font-bold text-xs flex items-center justify-center shrink-0 ${badgeColor}`}>
                    #{sibling.order}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                    <UniversalAvatar 
                        person={sibling} 
                        onUpdatePhoto={onUpdatePhoto} 
                        onOpenPreview={onOpenPreview}
                        size="md" 
                        gender={type === 'sister' ? 'female' : 'male'}
                    />
                </div>

                <div className="min-w-0 flex-1">
                    <h4 className="font-bold text-slate-900 group-hover:text-tropical-700 transition-colors text-sm sm:text-base flex items-center gap-1.5 truncate">
                        <span className="truncate">{sibling.name}</span>
                        {sibling.isPet && (
                            <i className="fa-solid fa-paw text-amber-600 text-xs shrink-0" title="Pet"></i>
                        )}
                        {cardIsNew && (
                            <span className="text-[10px] font-bold bg-emerald-100 text-emerald-700 border border-emerald-200 px-1.5 py-0.5 rounded-full shrink-0">
                                New
                            </span>
                        )}
                        {sibling.whatsapp && (
                            <a 
                                href={`https://wa.me/${sibling.whatsapp.replace(/[^0-9]/g, '')}`} 
                                target="_blank" 
                                rel="noopener noreferrer"
                                title={t.whatsappContact}
                                className="text-emerald-500 hover:text-emerald-600 text-sm shrink-0"
                                onClick={(e) => e.stopPropagation()}
                            >
                                <i className="fa-brands fa-whatsapp"></i>
                            </a>
                        )}
                    </h4>
                    {sibling.spouse ? (
                        <div className="flex items-center space-x-1.5 text-xs text-slate-500 mt-0.5 truncate">
                            <i className="fa-solid fa-heart text-rose-400 text-[10px] shrink-0"></i>
                            <span className="truncate">{t.spouse}: <strong>{sibling.spouse}</strong></span>
                        </div>
                    ) : (
                        <span className="text-[11px] text-slate-400 italic block">{t.noSpouse}</span>
                    )}

                    <div className="flex items-center flex-wrap gap-1.5 mt-1.5">
                        <span className="text-[10px] font-semibold bg-slate-100 text-slate-600 px-2 py-0.5 rounded-md border border-slate-200">
                            <i className="fa-solid fa-child text-tropical-600 mr-1"></i>
                            {gen3Count} {t.childrenCount}
                        </span>
                        {gen4Count > 0 && (
                            <span className="text-[10px] font-semibold bg-amber-50 text-amber-700 px-2 py-0.5 rounded-md border border-amber-200">
                                <i className="fa-solid fa-baby text-amber-500 mr-1"></i>
                                {gen4Count} {t.bisnietosCount}
                            </span>
                        )}
                    </div>
                    {sibling.updatedAt && (
                        <p className="text-[10px] text-slate-400 mt-1">
                            Updated {formatUpdatedDate(sibling.updatedAt)}
                        </p>
                    )}
                </div>
            </div>

            <button 
                onClick={() => onSelectSibling(sibling.id)}
                className="w-full sm:w-auto shrink-0 bg-tropical-50 hover:bg-tropical-500 text-tropical-700 hover:text-white px-3.5 py-2 rounded-xl text-xs font-semibold border border-tropical-200 hover:border-tropical-500 transition flex items-center justify-center gap-1.5 shadow-sm"
            >
                <span>{t.exploreBranch}</span>
                {branchIsNew && (
                    <span className="text-[9px] font-bold bg-emerald-500 text-white px-1.5 py-0.5 rounded-full leading-none">
                        New
                    </span>
                )}
                <i className="fa-solid fa-chevron-right text-[10px]"></i>
            </button>
        </div>
    );
}

// --- BRANCH DRILL-DOWN MODAL WITH FULL EDITING FOR ALL GENERATIONS ---
function BranchDrillDownModal({ sibling, onClose, onUpdatePhoto, onOpenPreview, onUpdateProfile, onAdd3rdGen, onAdd4thGen, onRequestDeleteMember, t, lang }) {
    const [showAdd3rdModal, setShowAdd3rdModal] = useState(false);
    const [selectedParentFor4th, setSelectedParentFor4th] = useState(null);
    const [editorName, setEditorName] = useState(getSavedEditorName);
    const [uploadingField, setUploadingField] = useState(null);

    // Sibling Edit State
    const [isEditingSibling, setIsEditingSibling] = useState(false);
    const [editedSibName, setEditedSibName] = useState(sibling.name || '');
    const [editedSibSpouse, setEditedSibSpouse] = useState(sibling.spouse || '');
    const [editedSibWhatsapp, setEditedSibWhatsapp] = useState(sibling.whatsapp || '');
    const [editedSibNote, setEditedSibNote] = useState(sibling.note || '');
    const [editedSibIsPet, setEditedSibIsPet] = useState(Boolean(sibling.isPet));

    // Descendant Edit State (3rd & 4th Gen)
    const [editingMember, setEditingMember] = useState(null);

    useEffect(() => {
        setEditedSibName(sibling.name || '');
        setEditedSibSpouse(sibling.spouse || '');
        setEditedSibWhatsapp(sibling.whatsapp || '');
        setEditedSibNote(sibling.note || '');
        setEditedSibIsPet(Boolean(sibling.isPet));
        setIsEditingSibling(false);
    }, [sibling]);

    const handleSaveSiblingProfile = () => {
        onUpdateProfile(sibling.id, {
            name: editedSibName,
            spouse: editedSibSpouse,
            whatsapp: editedSibWhatsapp,
            note: editedSibNote,
            isPet: Boolean(editedSibIsPet)
        }, editorName);
        setIsEditingSibling(false);
    };

    const handleSaveDescendantProfile = (e) => {
        e.preventDefault();
        if (!editingMember) return;
        const updates = {
            name: editingMember.name,
            spouse: editingMember.spouse || '',
            photo: editingMember.photo || '',
            spousePhoto: editingMember.spousePhoto || '',
            whatsapp: editingMember.whatsapp || '',
            isPet: Boolean(editingMember.isPet)
        };
        if (editingMember.gen === 4) {
            updates.age = parseInt(editingMember.age) || 0;
            updates.gender = editingMember.gender || 'male';
        }
        onUpdateProfile(editingMember.id, updates, editorName);
        setEditingMember(null);
    };

    // 3rd Gen Form State
    const [new3rdName, setNew3rdName] = useState('');
    const [new3rdSpouse, setNew3rdSpouse] = useState('');
    const [new3rdSpousePhoto, setNew3rdSpousePhoto] = useState('');
    const [new3rdWhatsapp, setNew3rdWhatsapp] = useState('');
    const [new3rdPhoto, setNew3rdPhoto] = useState('');
    const [new3rdIsPet, setNew3rdIsPet] = useState(false);

    // 4th Gen Form State
    const [new4thName, setNew4thName] = useState('');
    const [new4thAge, setNew4thAge] = useState('');
    const [new4thGender, setNew4thGender] = useState('female');
    const [new4thSpouse, setNew4thSpouse] = useState('');
    const [new4thSpousePhoto, setNew4thSpousePhoto] = useState('');
    const [new4thWhatsapp, setNew4thWhatsapp] = useState('');
    const [new4thPhoto, setNew4thPhoto] = useState('');
    const [new4thIsPet, setNew4thIsPet] = useState(false);

    const uploadFormPhoto = async (file, folder, fieldKey, onSuccess) => {
        if (!file) return;
        try {
            setUploadingField(fieldKey);
            if (window.storage) {
                const storageRef = window.storage.ref(`${folder}/${Date.now()}_${file.name}`);
                const snap = await storageRef.put(file);
                const url = await snap.ref.getDownloadURL();
                onSuccess(url);
            } else {
                await new Promise((resolve) => {
                    const reader = new FileReader();
                    reader.onload = (ev) => {
                        onSuccess(ev.target.result);
                        resolve();
                    };
                    reader.readAsDataURL(file);
                });
            }
        } catch (err) {
            console.error("Photo upload error:", err);
            alert("Error uploading photo. Please try again.");
        } finally {
            setUploadingField(null);
        }
    };

    const handle3rdPhotoUpload = (e) => {
        uploadFormPhoto(e.target.files[0], 'gen3', 'new3rdPhoto', setNew3rdPhoto);
    };

    const handle3rdSpousePhotoUpload = (e) => {
        uploadFormPhoto(e.target.files[0], 'gen3', 'new3rdSpousePhoto', setNew3rdSpousePhoto);
    };

    const handle4thPhotoUpload = (e) => {
        uploadFormPhoto(e.target.files[0], 'gen4', 'new4thPhoto', setNew4thPhoto);
    };

    const handle4thSpousePhotoUpload = (e) => {
        uploadFormPhoto(e.target.files[0], 'gen4', 'new4thSpousePhoto', setNew4thSpousePhoto);
    };

    const handleEditPhotoUpload = (e, field) => {
        if (!editingMember) return;
        const folder = editingMember.gen === 4 ? 'gen4' : 'gen3';
        uploadFormPhoto(e.target.files[0], folder, `edit-${field}`, (url) => {
            setEditingMember(prev => prev ? { ...prev, [field]: url } : prev);
        });
    };

    const submit3rdGen = (e) => {
        e.preventDefault();
        if (!new3rdName.trim()) return;
        onAdd3rdGen({
            name: new3rdName,
            spouse: new3rdSpouse,
            spousePhoto: new3rdSpousePhoto,
            whatsapp: new3rdWhatsapp,
            photo: new3rdPhoto,
            isPet: Boolean(new3rdIsPet)
        }, editorName);
        setNew3rdName('');
        setNew3rdSpouse('');
        setNew3rdSpousePhoto('');
        setNew3rdWhatsapp('');
        setNew3rdPhoto('');
        setNew3rdIsPet(false);
        setShowAdd3rdModal(false);
    };

    const submit4thGen = (e) => {
        e.preventDefault();
        if (!new4thName.trim() || !selectedParentFor4th) return;
        onAdd4thGen(selectedParentFor4th, {
            name: new4thName,
            age: new4thAge,
            gender: new4thGender,
            spouse: new4thSpouse,
            spousePhoto: new4thSpousePhoto,
            whatsapp: new4thWhatsapp,
            photo: new4thPhoto,
            isPet: Boolean(new4thIsPet)
        }, editorName);
        setNew4thName('');
        setNew4thAge('');
        setNew4thSpouse('');
        setNew4thSpousePhoto('');
        setNew4thWhatsapp('');
        setNew4thPhoto('');
        setNew4thIsPet(false);
        setSelectedParentFor4th(null);
    };

    return (
        <div className="fixed inset-0 z-50 overflow-y-auto bg-slate-900/80 backdrop-blur-sm flex items-start justify-center p-2 sm:p-4">
            <div className="bg-white rounded-3xl max-w-4xl w-full shadow-2xl border border-slate-200 overflow-hidden my-auto animate-in fade-in zoom-in duration-200">
                <div className="bg-gradient-to-r from-caribbean-dark to-tropical-900 text-white p-5 sm:p-6 relative">
                    <div className="flex items-center justify-between pb-3 mb-3 border-b border-white/10">
                        <button 
                            onClick={onClose}
                            className="inline-flex items-center gap-1.5 bg-white/10 hover:bg-white/20 text-white text-xs font-bold px-3 py-1.5 rounded-xl border border-white/20 transition cursor-pointer"
                        >
                            <i className="fa-solid fa-arrow-left"></i>
                            <span>{lang === 'es' ? '← Volver al Árbol' : '← Back to Family Tree'}</span>
                        </button>
                        <button 
                            onClick={onClose}
                            className="text-slate-400 hover:text-white bg-white/10 w-8 h-8 rounded-full flex items-center justify-center transition"
                        >
                            <i className="fa-solid fa-xmark text-base"></i>
                        </button>
                    </div>

                    {/* SIBLING & SPOUSE HEADER AVATARS */}
                    <div className="flex items-center flex-wrap gap-4 sm:gap-6">
                        {/* Sibling Avatar */}
                        <div className="flex flex-col items-center">
                            <UniversalAvatar 
                                person={sibling} 
                                onUpdatePhoto={onUpdatePhoto} 
                                onOpenPreview={onOpenPreview}
                                size="lg" 
                                gender={sibling.type === 'sister' ? 'female' : 'male'}
                            />
                            <span className="text-[10px] text-tropical-300 font-semibold mt-1">
                                {sibling.type === 'sister' ? 'Sister' : 'Brother'}
                            </span>
                        </div>

                        {/* Spouse Avatar (if spouse or spousePhoto exists) */}
                        {(sibling.spouse || sibling.spousePhoto) && (
                            <>
                                <div className="text-amber-400 font-serif-title text-xl font-bold">
                                    &
                                </div>
                                <div className="flex flex-col items-center">
                                    <UniversalAvatar 
                                        person={{
                                            id: `${sibling.id}-spouse`,
                                            name: sibling.spouse || 'Spouse',
                                            photo: sibling.spousePhoto || '',
                                            relationship: `Spouse of ${sibling.name}`
                                        }} 
                                        onUpdatePhoto={onUpdatePhoto} 
                                        onOpenPreview={onOpenPreview}
                                        size="lg" 
                                        gender={sibling.type === 'sister' ? 'male' : 'female'}
                                    />
                                    <span className="text-[10px] text-pink-300 font-semibold mt-1">
                                        Spouse / Partner
                                    </span>
                                </div>
                            </>
                        )}

                        <div className="flex-1 min-w-[200px]">
                            <div className="flex items-center space-x-2 flex-wrap">
                                <span className="bg-amber-400 text-slate-900 text-xs font-bold px-2 py-0.5 rounded">
                                    Sibling #{sibling.order}
                                </span>
                                <span className="text-tropical-300 text-xs uppercase tracking-wider font-semibold">
                                    Branch Tree
                                </span>
                                {isWithinLast14Days(sibling.updatedAt) && (
                                    <span className="text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-400/40 px-2 py-0.5 rounded-full">
                                        New
                                    </span>
                                )}
                                <button 
                                    type="button"
                                    onClick={() => setIsEditingSibling(!isEditingSibling)}
                                    className="text-amber-300 hover:text-amber-100 text-xs font-semibold underline flex items-center gap-1 ml-2"
                                >
                                    <i className="fa-solid fa-pen-to-square"></i> {t.editMember}
                                </button>
                            </div>

                            {!isEditingSibling ? (
                                <div>
                                    <h3 className="text-2xl font-extrabold font-serif-title text-white mt-1 flex items-center gap-2 flex-wrap">
                                        <span>{sibling.name}</span>
                                        {sibling.isPet && (
                                            <i className="fa-solid fa-paw text-amber-300 text-base" title="Pet"></i>
                                        )}
                                        {sibling.whatsapp && (
                                            <a 
                                                href={`https://wa.me/${sibling.whatsapp.replace(/[^0-9]/g, '')}`} 
                                                target="_blank" 
                                                rel="noopener noreferrer"
                                                className="inline-flex items-center gap-1 bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold px-2.5 py-1 rounded-full shadow transition"
                                            >
                                                <i className="fa-brands fa-whatsapp"></i> WhatsApp
                                            </a>
                                        )}
                                    </h3>
                                    <p className="text-xs text-tropical-200 mt-0.5">
                                        <i className="fa-solid fa-heart text-rose-400 mr-1"></i>
                                        {t.spouse}: <strong className="text-white">{sibling.spouse || t.noSpouse}</strong>
                                    </p>
                                    {sibling.updatedAt && (
                                        <p className="text-[10px] text-slate-400 mt-1">
                                            Updated {formatUpdatedDate(sibling.updatedAt)}
                                        </p>
                                    )}
                                </div>
                            ) : (
                                <div className="mt-2 space-y-2 bg-slate-900/90 p-3 rounded-xl border border-amber-400/40">
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                        <input 
                                            type="text" 
                                            value={editedSibName}
                                            onChange={(e) => setEditedSibName(e.target.value)}
                                            placeholder="Full Name"
                                            className="text-xs p-2 rounded bg-slate-800 text-white border border-slate-700 outline-none"
                                        />
                                        <input 
                                            type="text" 
                                            value={editedSibSpouse}
                                            onChange={(e) => setEditedSibSpouse(e.target.value)}
                                            placeholder="Spouse Name"
                                            className="text-xs p-2 rounded bg-slate-800 text-white border border-slate-700 outline-none"
                                        />
                                    </div>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                        <input 
                                            type="text" 
                                            value={editedSibWhatsapp}
                                            onChange={(e) => setEditedSibWhatsapp(e.target.value)}
                                            placeholder="WhatsApp (e.g. +50499998888)"
                                            className="text-xs p-2 rounded bg-slate-800 text-white border border-slate-700 outline-none"
                                        />
                                        <input 
                                            type="text" 
                                            value={editorName}
                                            onChange={(e) => setEditorName(e.target.value)}
                                            placeholder="Your Name (Editor)"
                                            className="text-xs p-2 rounded bg-slate-800 text-white border border-slate-700 outline-none"
                                        />
                                    </div>
                                    <div className="flex items-center justify-between flex-wrap gap-2 pt-1">
                                        <div className="flex items-center justify-end space-x-2">
                                            <button 
                                                onClick={() => setIsEditingSibling(false)}
                                                className="px-3 py-1 bg-slate-700 text-xs font-semibold rounded text-slate-300"
                                            >
                                                {t.cancel}
                                            </button>
                                            <button 
                                                onClick={handleSaveSiblingProfile}
                                                className="px-3 py-1 bg-emerald-600 text-xs font-bold rounded text-white shadow"
                                            >
                                                {t.saveChanges}
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>

                <div className="bg-slate-100 px-6 py-3 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
                    <div className="text-xs text-slate-600 font-medium">
                        <i className="fa-solid fa-sitemap text-tropical-600 mr-1.5"></i>
                        3rd Generation Nietos & 4th Generation Bisnietos
                    </div>
                    <button 
                        onClick={() => setShowAdd3rdModal(true)}
                        className="bg-tropical-600 hover:bg-tropical-700 text-white px-3.5 py-1.5 rounded-xl text-xs font-bold transition shadow flex items-center gap-1.5"
                    >
                        <i className="fa-solid fa-plus"></i> Add Nieto (3rd Gen)
                    </button>
                </div>

                <div className="p-4 sm:p-6 sm:max-h-[70vh] sm:overflow-y-auto custom-scrollbar space-y-6">
                    {(!sibling.children || sibling.children.length === 0) ? (
                        <div className="text-center py-12 bg-slate-50 rounded-2xl border-2 border-dashed border-slate-200">
                            <i className="fa-solid fa-users text-4xl text-slate-300 mb-2"></i>
                            <p className="text-slate-600 font-semibold text-sm">No 3rd generation nietos recorded yet.</p>
                            <p className="text-xs text-slate-400 mt-1">Click 'Add Nieto (3rd Gen)' above to start building this branch!</p>
                        </div>
                    ) : (
                        <div className="space-y-6">
                            {sibling.children.map((child) => {
                                const childIsNew = isWithinLast14Days(child.updatedAt);
                                const nonPetBisnietosCount = child.children ? child.children.filter(gc => !gc.isPet).length : 0;
                                return (
                                    <div key={child.id} className="bg-slate-50 border border-slate-200 rounded-2xl p-5 shadow-sm relative">
                                        <div className="absolute top-4 right-4 flex items-center space-x-1.5">
                                            <button 
                                                onClick={() => setEditingMember({ ...child, gen: 3 })}
                                                title="Edit member details"
                                                className="text-slate-400 hover:text-tropical-600 p-1.5 transition text-xs"
                                            >
                                                <i className="fa-solid fa-pen"></i>
                                            </button>
                                            <button 
                                                onClick={() => onRequestDeleteMember(child.id, 3)}
                                                title={t.deleteMember}
                                                className="text-slate-400 hover:text-rose-600 p-1.5 transition text-xs"
                                            >
                                                <i className="fa-solid fa-trash"></i>
                                            </button>
                                        </div>

                                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
                                            <div className="flex items-center space-x-4">
                                                <div className="flex items-center gap-1.5 shrink-0">
                                                    <UniversalAvatar 
                                                        person={child} 
                                                        onUpdatePhoto={onUpdatePhoto} 
                                                        onOpenPreview={onOpenPreview}
                                                        size="md" 
                                                        gender="male"
                                                    />
                                                    {child.spousePhoto && (
                                                        <UniversalAvatar 
                                                            person={{
                                                                id: `${child.id}-spouse`,
                                                                name: child.spouse || 'Spouse',
                                                                photo: child.spousePhoto,
                                                                relationship: `Spouse of ${child.name}`
                                                            }} 
                                                            onUpdatePhoto={onUpdatePhoto} 
                                                            onOpenPreview={onOpenPreview}
                                                            size="md" 
                                                            gender="female"
                                                        />
                                                    )}
                                                </div>
                                                <div>
                                                    <div className="flex items-center gap-1.5 flex-wrap">
                                                        <span className="text-[10px] font-bold bg-tropical-100 text-tropical-800 px-2 py-0.5 rounded-full uppercase tracking-wider">
                                                            Nieto (3rd Gen)
                                                        </span>
                                                        {childIsNew && (
                                                            <span className="text-[10px] font-bold bg-emerald-100 text-emerald-700 border border-emerald-200 px-1.5 py-0.5 rounded-full">
                                                                New
                                                            </span>
                                                        )}
                                                    </div>
                                                    <h4 className="font-bold text-slate-900 text-base mt-0.5 flex items-center gap-2 flex-wrap">
                                                        <span>{child.name}</span>
                                                        {child.isPet && (
                                                            <i className="fa-solid fa-paw text-amber-600 text-xs" title="Pet"></i>
                                                        )}
                                                        {child.whatsapp && (
                                                            <a 
                                                                href={`https://wa.me/${child.whatsapp.replace(/[^0-9]/g, '')}`} 
                                                                target="_blank" 
                                                                rel="noopener noreferrer"
                                                                className="text-emerald-500 hover:text-emerald-600 text-xs"
                                                                title={t.whatsappContact}
                                                            >
                                                                <i className="fa-brands fa-whatsapp"></i>
                                                            </a>
                                                        )}
                                                    </h4>
                                                    {child.spouse ? (
                                                        <div className="flex items-center space-x-3 text-xs text-slate-500 mt-0.5">
                                                            <span><i className="fa-solid fa-heart text-rose-400 text-[10px]"></i> {t.spouse}: {child.spouse}</span>
                                                        </div>
                                                    ) : (
                                                        <span className="text-xs text-slate-400 italic">{t.noSpouse}</span>
                                                    )}
                                                    {child.updatedAt && (
                                                        <p className="text-[10px] text-slate-400 mt-1">
                                                            Updated {formatUpdatedDate(child.updatedAt)}
                                                        </p>
                                                    )}
                                                </div>
                                            </div>

                                            <button 
                                                onClick={() => setSelectedParentFor4th(child.id)}
                                                className="bg-amber-500 hover:bg-amber-600 text-slate-900 px-3 py-1.5 rounded-xl text-xs font-bold transition shadow-sm flex items-center justify-center gap-1.5 self-start sm:self-center"
                                            >
                                                <i className="fa-solid fa-baby"></i> Add Bisnieto (4th Gen)
                                            </button>
                                        </div>

                                        <div className="mt-4 pl-4 sm:pl-6 border-l-2 border-amber-300 space-y-3">
                                            <h5 className="text-xs font-bold text-amber-700 uppercase tracking-wider flex items-center gap-1">
                                                <i className="fa-solid fa-child-reaching text-amber-500"></i>
                                                Bisnietos (4th Gen) ({nonPetBisnietosCount})
                                            </h5>

                                            {(!child.children || child.children.length === 0) ? (
                                                <p className="text-xs text-slate-400 italic">No 4th generation bisnietos added yet under {child.name}.</p>
                                            ) : (
                                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                                    {child.children.map(gchild => {
                                                        const gchildIsNew = isWithinLast14Days(gchild.updatedAt);
                                                        return (
                                                            <div key={gchild.id} className="bg-white border border-slate-200 rounded-xl p-3 flex items-center justify-between shadow-sm relative group gap-2">
                                                                <div className="flex items-center space-x-2.5 min-w-0">
                                                                    <div className="flex items-center gap-1 shrink-0">
                                                                        <UniversalAvatar 
                                                                            person={gchild} 
                                                                            onUpdatePhoto={onUpdatePhoto} 
                                                                            onOpenPreview={onOpenPreview}
                                                                            size="sm" 
                                                                            gender={gchild.gender || 'female'}
                                                                        />
                                                                        {gchild.spousePhoto && (
                                                                            <UniversalAvatar 
                                                                                person={{
                                                                                    id: `${gchild.id}-spouse`,
                                                                                    name: gchild.spouse || 'Spouse',
                                                                                    photo: gchild.spousePhoto,
                                                                                    relationship: `Spouse of ${gchild.name}`
                                                                                }} 
                                                                                onUpdatePhoto={onUpdatePhoto} 
                                                                                onOpenPreview={onOpenPreview}
                                                                                size="sm" 
                                                                                gender={gchild.gender === 'male' ? 'female' : 'male'}
                                                                            />
                                                                        )}
                                                                    </div>
                                                                    <div className="min-w-0">
                                                                        <p className="text-xs font-bold text-slate-900 flex items-center gap-1 flex-wrap">
                                                                            <span className="truncate">{gchild.name}</span>
                                                                            {gchild.isPet && (
                                                                                <i className="fa-solid fa-paw text-amber-600 text-[10px]" title="Pet"></i>
                                                                            )}
                                                                            {gchildIsNew && (
                                                                                <span className="text-[9px] font-bold bg-emerald-100 text-emerald-700 border border-emerald-200 px-1.5 py-0.5 rounded-full">
                                                                                    New
                                                                                </span>
                                                                            )}
                                                                            {gchild.whatsapp && (
                                                                                <a 
                                                                                    href={`https://wa.me/${gchild.whatsapp.replace(/[^0-9]/g, '')}`} 
                                                                                    target="_blank" 
                                                                                    rel="noopener noreferrer"
                                                                                    className="text-emerald-500 text-xs"
                                                                                >
                                                                                    <i className="fa-brands fa-whatsapp"></i>
                                                                                </a>
                                                                            )}
                                                                        </p>
                                                                        <span className="text-[10px] text-slate-500 font-medium block">Age: {gchild.age || 'N/A'} yrs</span>
                                                                        {gchild.spouse && (
                                                                            <span className="text-[10px] text-slate-500 block truncate">
                                                                                <i className="fa-solid fa-heart text-rose-400 text-[9px] mr-1"></i>
                                                                                {gchild.spouse}
                                                                            </span>
                                                                        )}
                                                                        {gchild.updatedAt && (
                                                                            <span className="text-[10px] text-slate-400 block">
                                                                                Updated {formatUpdatedDate(gchild.updatedAt)}
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                                <div className="flex items-center space-x-1 shrink-0">
                                                                    <button 
                                                                        onClick={() => setEditingMember({ ...gchild, gen: 4 })}
                                                                        className="text-slate-300 hover:text-tropical-600 transition p-1"
                                                                        title="Edit details"
                                                                    >
                                                                        <i className="fa-solid fa-pen text-xs"></i>
                                                                    </button>
                                                                    <button 
                                                                        onClick={() => onRequestDeleteMember(gchild.id, 4)}
                                                                        className="text-slate-300 hover:text-rose-600 transition p-1"
                                                                        title={t.deleteMember}
                                                                    >
                                                                        <i className="fa-solid fa-trash text-xs"></i>
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>

                <div className="bg-slate-50 p-4 border-t border-slate-200 text-right">
                    <button 
                        onClick={onClose}
                        className="bg-slate-800 hover:bg-slate-900 text-white px-5 py-2 rounded-xl text-xs font-bold transition shadow"
                    >
                        Done Viewing
                    </button>
                </div>
            </div>

            {/* EDIT DESCENDANT MODAL (3RD / 4TH GEN) */}
            {editingMember && (
                <div className="fixed inset-0 z-[60] bg-slate-900/80 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200 animate-in fade-in zoom-in duration-150 max-h-[90vh] overflow-y-auto custom-scrollbar">
                        <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
                            <h3 className="text-lg font-bold text-slate-900 font-serif-title flex items-center gap-2">
                                <i className="fa-solid fa-user-pen text-tropical-600"></i>
                                {editingMember.gen === 3 ? 'Edit Nieto (3rd Gen)' : 'Edit Bisnieto (4th Gen)'}
                            </h3>
                            <button 
                                onClick={() => setEditingMember(null)}
                                className="text-slate-400 hover:text-slate-600 text-lg"
                            >
                                <i className="fa-solid fa-xmark"></i>
                            </button>
                        </div>

                        <form onSubmit={handleSaveDescendantProfile} className="space-y-4">
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Full Name</label>
                                <input 
                                    type="text" 
                                    required
                                    value={editingMember.name || ''}
                                    onChange={(e) => setEditingMember({ ...editingMember, name: e.target.value })}
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>

                            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 bg-slate-50 p-2.5 rounded-xl border border-slate-200 cursor-pointer">
                                <input 
                                    type="checkbox"
                                    checked={Boolean(editingMember.isPet)}
                                    onChange={(e) => setEditingMember({ ...editingMember, isPet: e.target.checked })}
                                    className="rounded border-slate-300 accent-amber-500"
                                />
                                <span>🐾 This is a pet, not a person</span>
                            </label>
                            {!editingMember.isPet && (
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Spouse/Partner Name (Optional)</label>
                                <input 
                                    type="text" 
                                    value={editingMember.spouse || ''}
                                    onChange={(e) => setEditingMember({ ...editingMember, spouse: e.target.value })}
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>
                            )}

                            {editingMember.gen === 4 && (
                                <div className="grid grid-cols-2 gap-3">
                                    <div>
                                        <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Age</label>
                                        <input 
                                            type="number" 
                                            min="0"
                                            max="100" 
                                            value={editingMember.age ?? ''}
                                            onChange={(e) => setEditingMember({ ...editingMember, age: e.target.value })}
                                            className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                        />
                                    </div>
                                    <div>
                                        <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Gender</label>
                                        <select 
                                            value={editingMember.gender || 'male'}
                                            onChange={(e) => setEditingMember({ ...editingMember, gender: e.target.value })}
                                            className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-white font-medium"
                                        >
                                            <option value="male">Male</option>
                                            <option value="female">Female</option>
                                        </select>
                                    </div>
                                </div>
                            )}

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">WhatsApp (e.g. +50499998888)</label>
                                <input 
                                    type="text" 
                                    value={editingMember.whatsapp || ''}
                                    onChange={(e) => setEditingMember({ ...editingMember, whatsapp: e.target.value })}
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Photo Upload</label>
                                <input 
                                    type="file" 
                                    accept="image/*" 
                                    onChange={(e) => handleEditPhotoUpload(e, 'photo')}
                                    className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-tropical-50 file:text-tropical-700 hover:file:bg-tropical-100"
                                />
                                {uploadingField === 'edit-photo' && (
                                    <p className="text-[11px] text-tropical-600 mt-1">Uploading photo...</p>
                                )}
                                {editingMember.photo && (
                                    <div className="flex items-center gap-3 mt-2"><img src={editingMember.photo} alt="Preview" className="w-12 h-12 rounded-full object-cover border" /><button type="button" onClick={() => setEditingMember({ ...editingMember, photo: '' })} className="text-[11px] font-semibold text-red-600 hover:underline">Remove photo</button></div>
                                )}
                            </div>

                            {!editingMember.isPet && (
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Spouse/Partner Photo Upload</label>
                                <input 
                                    type="file" 
                                    accept="image/*" 
                                    onChange={(e) => handleEditPhotoUpload(e, 'spousePhoto')}
                                    className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-pink-50 file:text-pink-700 hover:file:bg-pink-100"
                                />
                                {uploadingField === 'edit-spousePhoto' && (
                                    <p className="text-[11px] text-pink-600 mt-1">Uploading spouse photo...</p>
                                )}
                                {editingMember.spousePhoto && (
                                    <div className="flex items-center gap-3 mt-2"><img src={editingMember.spousePhoto} alt="Spouse Preview" className="w-12 h-12 rounded-full object-cover border" /><button type="button" onClick={() => setEditingMember({ ...editingMember, spousePhoto: '' })} className="text-[11px] font-semibold text-red-600 hover:underline">Remove photo</button></div>
                                )}
                            </div>
                            )}

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Your Name (Editor)</label>
                                <input 
                                    type="text" 
                                    value={editorName}
                                    onChange={(e) => setEditorName(e.target.value)}
                                    placeholder="e.g. Liliana Mandujano (optional)"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>

                            <div className="flex justify-end space-x-2 pt-2">
                                <button 
                                    type="button"
                                    onClick={() => setEditingMember(null)}
                                    className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200"
                                >
                                    {t.cancel}
                                </button>
                                <button 
                                    type="submit"
                                    disabled={Boolean(uploadingField)}
                                    className="px-5 py-2 rounded-xl text-xs font-bold text-white bg-tropical-600 hover:bg-tropical-700 shadow disabled:opacity-60"
                                >
                                    {t.saveChanges}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* SUB-MODAL: ADD 3RD GEN NIETO */}
            {showAdd3rdModal && (
                <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 max-h-[90vh] overflow-y-auto custom-scrollbar">
                        <h3 className="text-lg font-bold text-slate-900 font-serif-title mb-1">
                            Add 3rd Gen Nieto
                        </h3>
                        <p className="text-xs text-slate-500 mb-4">Adding nieto under {sibling.name}</p>
                        
                        <form onSubmit={submit3rdGen} className="space-y-4">
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Full Name</label>
                                <input 
                                    type="text" 
                                    required
                                    value={new3rdName}
                                    onChange={(e) => setNew3rdName(e.target.value)}
                                    placeholder="e.g. Oscar Alfredo Matute"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>
                            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 bg-slate-50 p-2.5 rounded-xl border border-slate-200 cursor-pointer">
                                <input 
                                    type="checkbox"
                                    checked={new3rdIsPet}
                                    onChange={(e) => setNew3rdIsPet(e.target.checked)}
                                    className="rounded border-slate-300 accent-amber-500"
                                />
                                <span>🐾 This is a pet, not a person</span>
                            </label>
                            {!new3rdIsPet && (
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Spouse/Partner Name (Optional)</label>
                                <input 
                                    type="text" 
                                    value={new3rdSpouse}
                                    onChange={(e) => setNew3rdSpouse(e.target.value)}
                                    placeholder="e.g. Ana Lucia"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>
                            )}
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">WhatsApp Number (Optional)</label>
                                <input 
                                    type="text" 
                                    value={new3rdWhatsapp}
                                    onChange={(e) => setNew3rdWhatsapp(e.target.value)}
                                    placeholder="e.g. +50499998888"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Photo Upload</label>
                                <input 
                                    type="file" 
                                    accept="image/*" 
                                    onChange={handle3rdPhotoUpload}
                                    className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-tropical-50 file:text-tropical-700 hover:file:bg-tropical-100"
                                />
                                {uploadingField === 'new3rdPhoto' && (
                                    <p className="text-[11px] text-tropical-600 mt-1">Uploading photo...</p>
                                )}
                                {new3rdPhoto && (
                                    <div className="flex items-center gap-3 mt-2"><img src={new3rdPhoto} alt="Preview" className="w-12 h-12 rounded-full object-cover border" /><button type="button" onClick={() => setNew3rdPhoto('')} className="text-[11px] font-semibold text-red-600 hover:underline">Remove photo</button></div>
                                )}
                            </div>
                            {!new3rdIsPet && (
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Spouse/Partner Photo Upload</label>
                                <input 
                                    type="file" 
                                    accept="image/*" 
                                    onChange={handle3rdSpousePhotoUpload}
                                    className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-pink-50 file:text-pink-700 hover:file:bg-pink-100"
                                />
                                {uploadingField === 'new3rdSpousePhoto' && (
                                    <p className="text-[11px] text-pink-600 mt-1">Uploading spouse photo...</p>
                                )}
                                {new3rdSpousePhoto && (
                                    <div className="flex items-center gap-3 mt-2"><img src={new3rdSpousePhoto} alt="Spouse Preview" className="w-12 h-12 rounded-full object-cover border" /><button type="button" onClick={() => setNew3rdSpousePhoto('')} className="text-[11px] font-semibold text-red-600 hover:underline">Remove photo</button></div>
                                )}
                            </div>
                            )}

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Your Name (Editor)</label>
                                <input 
                                    type="text" 
                                    value={editorName}
                                    onChange={(e) => setEditorName(e.target.value)}
                                    placeholder="e.g. Liliana Mandujano (optional)"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>

                            <div className="flex justify-end space-x-2 pt-2">
                                <button 
                                    type="button"
                                    onClick={() => setShowAdd3rdModal(false)}
                                    className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200"
                                >
                                    {t.cancel}
                                </button>
                                <button 
                                    type="submit"
                                    disabled={Boolean(uploadingField)}
                                    className="px-4 py-2 rounded-xl text-xs font-bold text-white bg-tropical-600 hover:bg-tropical-700 shadow disabled:opacity-60"
                                >
                                    Save Nieto
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* SUB-MODAL: ADD 4TH GEN BISNIETO */}
            {selectedParentFor4th && (
                <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 max-h-[90vh] overflow-y-auto custom-scrollbar">
                        <h3 className="text-lg font-bold text-slate-900 font-serif-title mb-1">
                            Add 4th Gen Bisnieto
                        </h3>
                        <p className="text-xs text-slate-500 mb-4">Adding bisnieto/bisnieta</p>
                        
                        <form onSubmit={submit4thGen} className="space-y-4">
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Full Name</label>
                                <input 
                                    type="text" 
                                    required
                                    value={new4thName}
                                    onChange={(e) => setNew4thName(e.target.value)}
                                    placeholder="e.g. Mateo Matute"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-amber-500 outline-none"
                                />
                            </div>
                            <div className="grid grid-cols-2 gap-3">
                                <div>
                                    <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Age</label>
                                    <input 
                                        type="number" 
                                        min="0" 
                                        max="100" 
                                        required
                                        value={new4thAge}
                                        onChange={(e) => setNew4thAge(e.target.value)}
                                        placeholder="e.g. 5"
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-amber-500 outline-none"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Gender</label>
                                    <select 
                                        value={new4thGender}
                                        onChange={(e) => setNew4thGender(e.target.value)}
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-amber-500 outline-none bg-white font-medium"
                                    >
                                        <option value="female">Female</option>
                                        <option value="male">Male</option>
                                    </select>
                                </div>
                            </div>
                            <label className="flex items-center gap-2 text-xs font-semibold text-slate-700 bg-slate-50 p-2.5 rounded-xl border border-slate-200 cursor-pointer">
                                <input 
                                    type="checkbox"
                                    checked={new4thIsPet}
                                    onChange={(e) => setNew4thIsPet(e.target.checked)}
                                    className="rounded border-slate-300 accent-amber-500"
                                />
                                <span>🐾 This is a pet, not a person</span>
                            </label>
                            {!new4thIsPet && (
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Spouse/Partner Name (Optional)</label>
                                <input 
                                    type="text" 
                                    value={new4thSpouse}
                                    onChange={(e) => setNew4thSpouse(e.target.value)}
                                    placeholder="e.g. Spouse or Partner name"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-amber-500 outline-none"
                                />
                            </div>
                            )}
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">WhatsApp Number (Optional)</label>
                                <input 
                                    type="text" 
                                    value={new4thWhatsapp}
                                    onChange={(e) => setNew4thWhatsapp(e.target.value)}
                                    placeholder="e.g. +50499998888"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-amber-500 outline-none"
                                />
                            </div>
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Photo Upload</label>
                                <input 
                                    type="file" 
                                    accept="image/*" 
                                    onChange={handle4thPhotoUpload}
                                    className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-amber-50 file:text-amber-700 hover:file:bg-amber-100"
                                />
                                {uploadingField === 'new4thPhoto' && (
                                    <p className="text-[11px] text-amber-600 mt-1">Uploading photo...</p>
                                )}
                                {new4thPhoto && (
                                    <div className="flex items-center gap-3 mt-2"><img src={new4thPhoto} alt="Preview" className="w-12 h-12 rounded-full object-cover border" /><button type="button" onClick={() => setNew4thPhoto('')} className="text-[11px] font-semibold text-red-600 hover:underline">Remove photo</button></div>
                                )}
                            </div>
                            {!new4thIsPet && (
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Spouse/Partner Photo Upload</label>
                                <input 
                                    type="file" 
                                    accept="image/*" 
                                    onChange={handle4thSpousePhotoUpload}
                                    className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-pink-50 file:text-pink-700 hover:file:bg-pink-100"
                                />
                                {uploadingField === 'new4thSpousePhoto' && (
                                    <p className="text-[11px] text-pink-600 mt-1">Uploading spouse photo...</p>
                                )}
                                {new4thSpousePhoto && (
                                    <div className="flex items-center gap-3 mt-2"><img src={new4thSpousePhoto} alt="Spouse Preview" className="w-12 h-12 rounded-full object-cover border" /><button type="button" onClick={() => setNew4thSpousePhoto('')} className="text-[11px] font-semibold text-red-600 hover:underline">Remove photo</button></div>
                                )}
                            </div>
                            )}

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Your Name (Editor)</label>
                                <input 
                                    type="text" 
                                    value={editorName}
                                    onChange={(e) => setEditorName(e.target.value)}
                                    placeholder="e.g. Liliana Mandujano (optional)"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-amber-500 outline-none"
                                />
                            </div>

                            <div className="flex justify-end space-x-2 pt-2">
                                <button 
                                    type="button"
                                    onClick={() => setSelectedParentFor4th(null)}
                                    className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200"
                                >
                                    {t.cancel}
                                </button>
                                <button 
                                    type="submit"
                                    disabled={Boolean(uploadingField)}
                                    className="px-4 py-2 rounded-xl text-xs font-bold text-slate-900 bg-amber-400 hover:bg-amber-500 shadow disabled:opacity-60"
                                >
                                    Save Bisnieto
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

// --- RESORT & COST ESTIMATOR VIEW ---
function ResortCostEstimatorView({ familyData, t }) {
    const [selectedBranchId, setSelectedBranchId] = useState('all');
    const [adultCount, setAdultCount] = useState(2);
    const [childCount, setChildCount] = useState(1);

    const PRICE_PER_ADULT = 565;
    const PRICE_PER_CHILD = 0;

    const allSiblings = useMemo(() => [...familyData.sisters, ...familyData.brothers], [familyData]);

    useEffect(() => {
        if (selectedBranchId === 'custom') return;

        if (selectedBranchId === 'all') {
            let adults = 1;
            let childrenUnder14 = 0;

            allSiblings.forEach(sib => {
                if (!sib.isPet) {
                    adults += 1;
                    if (sib.spouse) adults += 1;
                }
                if (sib.children) {
                    sib.children.forEach(c => {
                        if (!c.isPet) {
                            adults += 1;
                            if (c.spouse) adults += 1;
                        }
                        if (c.children) {
                            c.children.forEach(gc => {
                                if (!gc.isPet) {
                                    if (gc.age <= 14) childrenUnder14 += 1;
                                    else adults += 1;
                                }
                            });
                        }
                    });
                }
            });
            setAdultCount(adults);
            setChildCount(childrenUnder14);
        } else {
            const sib = allSiblings.find(s => s.id === selectedBranchId);
            if (sib) {
                let adults = sib.isPet ? 0 : 1;
                if (!sib.isPet && sib.spouse) adults += 1;
                let childrenUnder14 = 0;

                if (sib.children) {
                    sib.children.forEach(c => {
                        if (!c.isPet) {
                            adults += 1;
                            if (c.spouse) adults += 1;
                        }
                        if (c.children) {
                            c.children.forEach(gc => {
                                if (!gc.isPet) {
                                    if (gc.age <= 14) childrenUnder14 += 1;
                                    else adults += 1;
                                }
                            });
                        }
                    });
                }
                setAdultCount(adults);
                setChildCount(childrenUnder14);
            }
        }
    }, [selectedBranchId, allSiblings]);

    const totalAdultCost = adultCount * PRICE_PER_ADULT;
    const totalChildCost = childCount * PRICE_PER_CHILD;
    const totalEstimatedCost = totalAdultCost + totalChildCost;
    const monthlyPayment = Math.ceil(totalEstimatedCost / 16);

    return (
        <div className="space-y-8">
            <div className="bg-gradient-to-r from-tropical-900 via-caribbean-dark to-slate-900 text-white rounded-3xl p-8 shadow-xl relative overflow-hidden">
                <div className="absolute right-0 top-0 w-96 h-96 bg-tropical-500/10 rounded-full blur-3xl pointer-events-none"></div>
                <div className="relative z-10 max-w-3xl">
                    <span className="px-3 py-1 bg-amber-400 text-slate-900 text-xs font-bold rounded-full uppercase tracking-wider">
                        {t.estimatorTag || "Reunion Package Estimator"}
                    </span>
                    <h2 className="text-2xl sm:text-4xl font-extrabold font-serif-title mt-2">
                        La Ensenada Beach Resort, Tela
                    </h2>
                    <p className="text-tropical-200 text-sm mt-2">
                        Dec 30, 2027 – Jan 2, 2028 (4 Days / 3 Nights All-Inclusive). Calculate package cost for your nuclear family or full branch.
                    </p>
                </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
                <div className="lg:col-span-7 bg-white rounded-3xl p-6 shadow-md border border-slate-200 space-y-6">
                    <h3 className="text-lg font-bold text-slate-900 border-b border-slate-100 pb-3 flex items-center gap-2">
                        <i className="fa-solid fa-calculator text-tropical-600"></i>
                        {t.selectBranchGuest || "Select Family Branch & Guest Count"}
                    </h3>

                    <div>
                        <label className="block text-xs font-bold text-slate-700 uppercase mb-2">
                            {t.presetBranchLabel || "Preset Branch Auto-Fill"}
                        </label>
                        <select 
                            value={selectedBranchId}
                            onChange={(e) => setSelectedBranchId(e.target.value)}
                            className="w-full text-sm p-3 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-slate-50 font-medium"
                        >
                            <option value="all">{t.entireTreeOption || "Entire Mandujano Legacy Tree (All Descendants)"}</option>
                            <option value="custom">{t.customCalcOption || "Custom Manual Calculation"}</option>
                            <optgroup label="Sisters Branches">
                                {familyData.sisters.map(s => (
                                    <option key={s.id} value={s.id}>Branch #{s.order}: {s.name}</option>
                                ))}
                            </optgroup>
                            <optgroup label="Brothers Branches">
                                {familyData.brothers.map(b => (
                                    <option key={b.id} value={b.id}>Branch #{b.order}: {b.name}</option>
                                ))}
                            </optgroup>
                        </select>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                        <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200">
                            <div className="flex items-center justify-between mb-2">
                                <div>
                                    <p className="text-sm font-bold text-slate-900">{t.adultsLabel || "Adults & Teens (15+)"}</p>
                                    <p className="text-xs text-slate-500">${PRICE_PER_ADULT} per person</p>
                                </div>
                                <i className="fa-solid fa-user text-tropical-600 text-lg"></i>
                            </div>
                            <div className="flex items-center space-x-3">
                                <button 
                                    onClick={() => setAdultCount(Math.max(1, adultCount - 1))}
                                    className="w-9 h-9 rounded-xl bg-white border border-slate-300 font-bold text-slate-700 hover:bg-slate-100 transition shadow-sm"
                                >
                                    -
                                </button>
                                <span className="text-xl font-bold text-slate-900 w-10 text-center">{adultCount}</span>
                                <button 
                                    onClick={() => setAdultCount(adultCount + 1)}
                                    className="w-9 h-9 rounded-xl bg-white border border-slate-300 font-bold text-slate-700 hover:bg-slate-100 transition shadow-sm"
                                >
                                    +
                                </button>
                            </div>
                        </div>

                        <div className="bg-amber-50/50 p-4 rounded-2xl border border-amber-200">
                            <div className="flex items-center justify-between mb-2">
                                <div>
                                    <p className="text-sm font-bold text-slate-900">{t.childrenLabel || "Children (0 - 14 yrs)"}</p>
                                    <p className="text-xs text-amber-700 font-bold">FREE ($0 per child)</p>
                                </div>
                                <i className="fa-solid fa-child text-amber-600 text-lg"></i>
                            </div>
                            <div className="flex items-center space-x-3">
                                <button 
                                    onClick={() => setChildCount(Math.max(0, childCount - 1))}
                                    className="w-9 h-9 rounded-xl bg-white border border-slate-300 font-bold text-slate-700 hover:bg-slate-100 transition shadow-sm"
                                >
                                    -
                                </button>
                                <span className="text-xl font-bold text-slate-900 w-10 text-center">{childCount}</span>
                                <button 
                                    onClick={() => setChildCount(childCount + 1)}
                                    className="w-9 h-9 rounded-xl bg-white border border-slate-300 font-bold text-slate-700 hover:bg-slate-100 transition shadow-sm"
                                >
                                    +
                                </button>
                            </div>
                        </div>
                    </div>

                    <div className="pt-2">
                        <h4 className="text-xs font-bold text-slate-700 uppercase tracking-wider mb-3">
                            {t.perksIncludedLabel || "All-Inclusive Reunion Perks Included:"}
                        </h4>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs text-slate-600">
                            <div className="flex items-center gap-2"><i className="fa-solid fa-check text-emerald-500"></i> Oceanfront Luxury Rooms</div>
                            <div className="flex items-center gap-2"><i className="fa-solid fa-check text-emerald-500"></i> All Meals & Buffet Dining</div>
                            <div className="flex items-center gap-2"><i className="fa-solid fa-check text-emerald-500"></i> Unlimited Beverages & Drinks</div>
                            <div className="flex items-center gap-2"><i className="fa-solid fa-check text-emerald-500"></i> Mandujano Gala Celebration Night</div>
                            <div className="flex items-center gap-2"><i className="fa-solid fa-check text-emerald-500"></i> Private Beach Pavilion Access</div>
                            <div className="flex items-center gap-2"><i className="fa-solid fa-check text-emerald-500"></i> Resort Kids Club & Waterpark</div>
                        </div>
                    </div>
                </div>

                <div className="lg:col-span-5 bg-gradient-to-b from-slate-900 to-caribbean-dark text-white rounded-3xl p-6 shadow-xl border border-slate-800 flex flex-col justify-between">
                    <div>
                        <span className="text-xs font-bold text-amber-400 uppercase tracking-widest block mb-1">
                            Cost Breakdown Summary
                        </span>
                        <h3 className="text-2xl font-bold font-serif-title text-white">
                            {t.estimatedTotalCostTitle || "Estimated Total Cost"}
                        </h3>

                        <div className="my-6 space-y-3 border-y border-slate-800 py-4">
                            <div className="flex justify-between items-center text-sm">
                                <span className="text-slate-300">{adultCount} Adults @ ${PRICE_PER_ADULT}</span>
                                <span className="font-bold text-white">${totalAdultCost.toLocaleString()}</span>
                            </div>
                            <div className="flex justify-between items-center text-sm">
                                <span className="text-slate-300">{childCount} Children (Up to 14 yrs)</span>
                                <span className="font-bold text-emerald-400">$0 (FREE)</span>
                            </div>
                            <div className="pt-2 border-t border-slate-800 flex justify-between items-center text-lg font-bold">
                                <span className="text-amber-300">Total All-Inclusive Package</span>
                                <span className="text-2xl font-serif-title text-amber-400">${totalEstimatedCost.toLocaleString()}</span>
                            </div>
                        </div>

                        <div className="bg-slate-800/80 p-4 rounded-2xl border border-slate-700/60">
                            <p className="text-xs font-bold text-tropical-300 uppercase tracking-wider mb-1">
                                {t.suggestedPaymentPlanTitle || "Suggested Payment Plan (16 Months)"}
                            </p>
                            <p className="text-xl font-extrabold text-white font-mono">
                                ${monthlyPayment} <span className="text-xs font-sans text-slate-400 font-normal">/ month</span>
                            </p>
                            <p className="text-[11px] text-slate-400 mt-1">
                                Lock in early rates by setting up automated installments.
                            </p>
                        </div>
                    </div>

                    <div className="pt-6">
                        <button 
                            onClick={() => alert(`Package quote of $${totalEstimatedCost} for ${adultCount} adults & ${childCount} children saved to your session!`)}
                            className="w-full bg-gradient-to-r from-amber-400 to-amber-500 hover:from-amber-500 hover:to-amber-600 text-slate-900 font-bold py-3.5 rounded-xl shadow-lg transition text-sm flex items-center justify-center gap-2"
                        >
                            <i className="fa-solid fa-file-invoice-dollar"></i>
                            {t.reserveEstimateBtn || "Reserve / Save Estimate"}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

// --- DIRECTORY VIEW ---
function DirectoryView({ familyData, searchQuery, setSearchQuery, onUpdatePhoto, onOpenPreview, onSelectSibling, t }) {
    const [selectedGenFilter, setSelectedGenFilter] = useState('all');

    const allMembers = useMemo(() => {
        const list = [];
        const { patriarch, matriarch, sisters, brothers } = familyData;

        list.push({ ...patriarch, relationship: '1st Gen Patriarch' });
        list.push({ ...matriarch, relationship: '1st Gen Matriarch' });

        const processSibling = (sib) => {
            list.push({
                id: sib.id,
                name: sib.name,
                gen: 2,
                type: sib.type,
                photo: sib.photo,
                relationship: `2nd Gen (${sib.type === 'sister' ? 'Sister' : 'Brother'} #${sib.order})`,
                spouse: sib.spouse,
                spousePhoto: sib.spousePhoto,
                whatsapp: sib.whatsapp,
                siblingId: sib.id
            });

            if (sib.children) {
                sib.children.forEach(c => {
                    list.push({
                        id: c.id,
                        name: c.name,
                        gen: 3,
                        photo: c.photo,
                        spouse: c.spouse,
                        whatsapp: c.whatsapp,
                        relationship: `3rd Gen (Child of ${sib.name})`,
                        siblingId: sib.id
                    });

                    if (c.children) {
                        c.children.forEach(gc => {
                            list.push({
                                id: gc.id,
                                name: gc.name,
                                gen: 4,
                                photo: gc.photo,
                                age: gc.age,
                                gender: gc.gender,
                                whatsapp: gc.whatsapp,
                                relationship: `4th Gen (Bisnieto of ${sib.name})`,
                                siblingId: sib.id
                            });
                        });
                    }
                });
            }
        };

        sisters.forEach(processSibling);
        brothers.forEach(processSibling);

        return list;
    }, [familyData]);

    const filtered = useMemo(() => {
        return allMembers.filter(m => {
            const matchesSearch = m.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
                                  (m.spouse && m.spouse.toLowerCase().includes(searchQuery.toLowerCase())) ||
                                  (m.relationship && m.relationship.toLowerCase().includes(searchQuery.toLowerCase()));
            const matchesGen = selectedGenFilter === 'all' || m.gen.toString() === selectedGenFilter;
            return matchesSearch && matchesGen;
        });
    }, [allMembers, searchQuery, selectedGenFilter]);

    return (
        <div className="space-y-6">
            <div className="bg-white rounded-2xl p-6 shadow-sm border border-slate-200 flex flex-col sm:flex-row items-center justify-between gap-4">
                <div className="w-full sm:w-auto">
                    <h2 className="text-xl font-bold font-serif-title text-slate-900">
                        {t.directoryTitle || "Mandujano Family Directory"}
                    </h2>
                    <p className="text-xs text-slate-500">Search all {allMembers.length} recorded family members across 4 generations.</p>
                </div>

                <div className="flex items-center flex-wrap sm:flex-nowrap gap-3 w-full sm:w-auto">
                    <select 
                        value={selectedGenFilter}
                        onChange={(e) => setSelectedGenFilter(e.target.value)}
                        className="text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-slate-50 font-medium"
                    >
                        <option value="all">{t.allGensOption || "All Generations (1st - 4th)"}</option>
                        <option value="1">1st Gen (Olga & Carlos)</option>
                        <option value="2">2nd Gen (10 Siblings)</option>
                        <option value="3">3rd Gen (Grandchildren)</option>
                        <option value="4">4th Gen (Great-Grandchildren)</option>
                    </select>

                    <div className="relative w-full sm:w-64">
                        <i className="fa-solid fa-magnifying-glass absolute left-3 top-3 text-slate-400 text-xs"></i>
                        <input 
                            type="text" 
                            value={searchQuery}
                            onChange={(e) => setSearchQuery(e.target.value)}
                            placeholder={t.searchPlaceholder || "Search by name..."}
                            className="w-full text-xs pl-8 pr-3 py-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                        />
                    </div>
                </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
                {filtered.map(member => (
                    <div key={member.id} className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm hover:shadow-md transition flex items-center space-x-3 group relative">
                        <UniversalAvatar 
                            person={member} 
                            onUpdatePhoto={onUpdatePhoto} 
                            onOpenPreview={onOpenPreview}
                            size="md" 
                            gender={member.gender || 'female'}
                        />
                        <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between">
                                <span className="text-[10px] font-bold uppercase tracking-wider text-tropical-700 bg-tropical-50 px-2 py-0.5 rounded border border-tropical-100">
                                    Gen {member.gen}
                                </span>
                                {member.whatsapp && (
                                    <a 
                                        href={`https://wa.me/${member.whatsapp.replace(/[^0-9]/g, '')}`} 
                                        target="_blank" 
                                        rel="noopener noreferrer"
                                        className="text-emerald-500 hover:text-emerald-600 text-xs"
                                        title={t.whatsappContact}
                                    >
                                        <i className="fa-brands fa-whatsapp"></i>
                                    </a>
                                )}
                            </div>
                            <h4 className="font-bold text-slate-900 text-sm truncate mt-1 group-hover:text-tropical-700 transition">
                                {member.name}
                            </h4>
                            <p className="text-[11px] text-slate-500 truncate">{member.relationship}</p>
                            {member.siblingId && (
                                <button 
                                    onClick={() => onSelectSibling(member.siblingId)}
                                    className="text-[10px] text-amber-600 hover:underline font-semibold mt-1 inline-block"
                                >
                                    View Branch &rarr;
                                </button>
                            )}
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}

// --- RSVP & GUESTBOOK MESSAGE BOARD VIEW ---
function RSVPMessageBoardView({ familyData, onAddRSVP, onAddMessage, onLikeMessage, t }) {
    const [rsvpName, setRsvpName] = useState('');
    const [rsvpBranch, setRsvpBranch] = useState('Branch #1: Camilo Mandujano');
    const [rsvpStatus, setRsvpStatus] = useState('Attending');
    const [rsvpAdults, setRsvpAdults] = useState(2);
    const [rsvpChildren, setRsvpChildren] = useState(0);
    const [rsvpNotes, setRsvpNotes] = useState('');

    const [msgAuthor, setMsgAuthor] = useState('');
    const [msgBranch, setMsgBranch] = useState('Branch #1');
    const [msgText, setMsgText] = useState('');

    const allSiblings = useMemo(() => [...familyData.sisters, ...familyData.brothers], [familyData]);
    const rsvps = familyData.rsvps || [];
    const messages = familyData.messages || [];

    const totalAttendingGuests = useMemo(() => {
        return rsvps.filter(r => r.status === 'Attending').reduce((acc, curr) => acc + (parseInt(curr.adults) || 0) + (parseInt(curr.children) || 0), 0);
    }, [rsvps]);

    const submitRSVP = (e) => {
        e.preventDefault();
        if (!rsvpName.trim()) return;
        onAddRSVP({
            name: rsvpName,
            branch: rsvpBranch,
            status: rsvpStatus,
            adults: parseInt(rsvpAdults) || 1,
            children: parseInt(rsvpChildren) || 0,
            notes: rsvpNotes
        });
        setRsvpName('');
        setRsvpNotes('');
    };

    const submitMessage = (e) => {
        e.preventDefault();
        if (!msgAuthor.trim() || !msgText.trim()) return;
        onAddMessage({
            author: msgAuthor,
            branch: msgBranch,
            text: msgText
        });
        setMsgAuthor('');
        setMsgText('');
    };

    return (
        <div className="space-y-10">
            <div className="bg-gradient-to-r from-tropical-900 to-caribbean-dark text-white rounded-3xl p-8 shadow-xl">
                <span className="px-3 py-1 bg-amber-400 text-slate-900 text-xs font-bold rounded-full uppercase tracking-wider">
                    {t.interactiveGuestPortalTag || "Interactive Guest Portal"}
                </span>
                <h2 className="text-2xl sm:text-4xl font-extrabold font-serif-title mt-2">
                    {t.rsvpBoardTitle || "RSVP & Guestbook Message Board"}
                </h2>
                <p className="text-tropical-200 text-sm mt-2 max-w-2xl">
                    Confirm your attendance for La Ensenada Beach Resort 2027–2028 and leave your blessings and wishes for Abuela Olga and the entire family!
                </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
                <div className="lg:col-span-6 bg-white rounded-3xl p-6 sm:p-8 shadow-md border border-slate-200 space-y-6">
                    <div className="border-b border-slate-100 pb-4">
                        <h3 className="text-xl font-bold font-serif-title text-slate-900 flex items-center gap-2">
                            <i className="fa-solid fa-envelope-open-text text-amber-500"></i>
                            {t.confirmRsvpTitle || "Confirm Your Reunion RSVP"}
                        </h3>
                        <p className="text-xs text-slate-500 mt-1">Official Evite RSVP Form for Mandujano Family Members</p>
                    </div>

                    <form onSubmit={submitRSVP} className="space-y-4">
                        <div>
                            <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                                {t.yourFullNameLabel || "Your Full Name"}
                            </label>
                            <input 
                                type="text" 
                                required
                                value={rsvpName}
                                onChange={(e) => setRsvpName(e.target.value)}
                                placeholder="e.g. Oscar Alfredo Matute"
                                className="w-full text-xs p-3 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                            />
                        </div>

                        <div>
                            <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                                {t.familyBranchLabel || "Family Branch"}
                            </label>
                            <select 
                                value={rsvpBranch}
                                onChange={(e) => setRsvpBranch(e.target.value)}
                                className="w-full text-xs p-3 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-slate-50 font-medium"
                            >
                                {allSiblings.map(s => (
                                    <option key={s.id} value={`Branch #${s.order}: ${s.name}`}>
                                        Branch #{s.order}: {s.name}
                                    </option>
                                ))}
                            </select>
                        </div>

                        <div>
                            <label className="block text-xs font-bold text-slate-700 uppercase mb-1.5">
                                {t.attendanceStatusLabel || "Attendance Status"}
                            </label>
                            <div className="grid grid-cols-3 gap-2">
                                <button
                                    type="button"
                                    onClick={() => setRsvpStatus('Attending')}
                                    className={`py-2.5 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 border ${
                                        rsvpStatus === 'Attending'
                                            ? 'bg-emerald-600 text-white border-emerald-600 shadow'
                                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                                    }`}
                                >
                                    <i className="fa-solid fa-circle-check"></i> Attending
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setRsvpStatus('Regrets')}
                                    className={`py-2.5 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 border ${
                                        rsvpStatus === 'Regrets'
                                            ? 'bg-rose-600 text-white border-rose-600 shadow'
                                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                                    }`}
                                >
                                    <i className="fa-solid fa-circle-xmark"></i> Regrets
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setRsvpStatus('Undecided')}
                                    className={`py-2.5 rounded-xl text-xs font-bold transition flex items-center justify-center gap-1.5 border ${
                                        rsvpStatus === 'Undecided'
                                            ? 'bg-amber-500 text-slate-900 border-amber-500 shadow'
                                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                                    }`}
                                >
                                    <i className="fa-solid fa-circle-question"></i> Undecided
                                </button>
                            </div>
                        </div>

                        {rsvpStatus === 'Attending' && (
                            <div className="grid grid-cols-2 gap-3 bg-emerald-50/60 p-4 rounded-2xl border border-emerald-200">
                                <div>
                                    <label className="block text-[11px] font-bold text-slate-700 uppercase mb-1">
                                        {t.adultsWord || "Adults"} (15+)
                                    </label>
                                    <input 
                                        type="number" 
                                        min="1" 
                                        max="20" 
                                        value={rsvpAdults}
                                        onChange={(e) => setRsvpAdults(e.target.value)}
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-emerald-500 outline-none bg-white font-bold"
                                    />
                                </div>
                                <div>
                                    <label className="block text-[11px] font-bold text-slate-700 uppercase mb-1">
                                        {t.kidsWord || "Children"} (0-14)
                                    </label>
                                    <input 
                                        type="number" 
                                        min="0" 
                                        max="20" 
                                        value={rsvpChildren}
                                        onChange={(e) => setRsvpChildren(e.target.value)}
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-emerald-500 outline-none bg-white font-bold"
                                    />
                                </div>
                            </div>
                        )}

                        <div>
                            <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                                {t.specialNotesLabel || "Special Notes / Dietary Requirements"}
                            </label>
                            <textarea 
                                rows="2"
                                value={rsvpNotes}
                                onChange={(e) => setRsvpNotes(e.target.value)}
                                placeholder="e.g. Arriving on Dec 30 afternoon, vegetarian meals needed..."
                                className="w-full text-xs p-3 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                            ></textarea>
                        </div>

                        <button 
                            type="submit"
                            className="w-full bg-gradient-to-r from-tropical-600 to-tropical-500 hover:from-tropical-700 hover:to-tropical-600 text-white font-bold py-3.5 rounded-xl shadow-md transition text-xs uppercase tracking-wider flex items-center justify-center gap-2"
                        >
                            <i className="fa-solid fa-paper-plane"></i> {t.submitRsvpBtn || "Submit RSVP Response"}
                        </button>
                    </form>
                </div>

                <div className="lg:col-span-6 space-y-6">
                    <div className="bg-white rounded-3xl p-6 shadow-md border border-slate-200 flex items-center justify-between">
                        <div>
                            <span className="text-xs font-bold text-slate-500 uppercase tracking-wider">
                                {t.confirmedAttendingLabel || "Confirmed Attending"}
                            </span>
                            <h4 className="text-3xl font-extrabold text-emerald-600 font-serif-title">
                                {totalAttendingGuests} {t.guestsWord || "Guests"}
                            </h4>
                        </div>
                        <div className="w-14 h-14 rounded-2xl bg-emerald-100 text-emerald-700 flex items-center justify-center text-2xl font-bold">
                            <i className="fa-solid fa-users"></i>
                        </div>
                    </div>

                    <div className="bg-white rounded-3xl p-6 shadow-md border border-slate-200">
                        <h3 className="text-lg font-bold font-serif-title text-slate-900 border-b border-slate-100 pb-3 flex items-center justify-between">
                            <span>{t.confirmedResponsesTitle || "Confirmed Responses"}</span>
                            <span className="text-xs font-sans font-semibold text-slate-400">{rsvps.length} {t.totalWord || "Total"}</span>
                        </h3>

                        <div className="mt-4 space-y-3 max-h-[380px] overflow-y-auto custom-scrollbar">
                            {rsvps.map((rsvp) => (
                                <div key={rsvp.id} className="bg-slate-50 border border-slate-200 rounded-2xl p-4 flex items-center justify-between gap-3">
                                    <div>
                                        <div className="flex items-center gap-2">
                                            <h5 className="font-bold text-slate-900 text-sm">{rsvp.name}</h5>
                                            <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                                                rsvp.status === 'Attending' ? 'bg-emerald-100 text-emerald-800 border-emerald-200' :
                                                rsvp.status === 'Regrets' ? 'bg-rose-100 text-rose-800 border-rose-200' :
                                                'bg-amber-100 text-amber-800 border-amber-200'
                                            }`}>
                                                {rsvp.status}
                                            </span>
                                        </div>
                                        <p className="text-xs text-slate-500 font-medium mt-0.5">{rsvp.branch}</p>
                                        {rsvp.notes && <p className="text-xs text-slate-600 italic mt-1">"{rsvp.notes}"</p>}
                                    </div>
                                    {rsvp.status === 'Attending' && (
                                        <div className="text-right shrink-0">
                                            <span className="text-xs font-bold text-slate-700 block">{rsvp.adults} {t.adultsWord || "Adults"}</span>
                                            {rsvp.children > 0 && <span className="text-[11px] text-amber-700 font-semibold block">{rsvp.children} {t.kidsWord || "Kids"}</span>}
                                        </div>
                                    )}
                                </div>
                            ))}
                        </div>
                    </div>
                </div>
            </div>

            {/* GUESTBOOK SECTION */}
            <div className="bg-white rounded-3xl p-6 sm:p-8 shadow-md border border-slate-200 space-y-8">
                <div className="border-b border-slate-100 pb-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                    <div>
                        <span className="text-xs font-bold text-amber-600 uppercase tracking-wider">
                            {t.familyGreetingsTag || "Family Greetings"}
                        </span>
                        <h3 className="text-2xl font-bold font-serif-title text-slate-900">
                            {t.guestbookTitle || "Guestbook & Blessings Board"}
                        </h3>
                        <p className="text-xs text-slate-500 mt-1">
                            {t.guestbookDesc || "Post your heartfelt messages, memories, and blessings for Abuela Olga and the family."}
                        </p>
                    </div>
                </div>

                <form onSubmit={submitMessage} className="bg-slate-50 p-5 rounded-2xl border border-slate-200 space-y-4">
                    <h4 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                        <i className="fa-solid fa-pen text-tropical-600"></i>
                        {t.writeGreetingHeading || "Write a Blessing or Greeting"}
                    </h4>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <input 
                            type="text" 
                            required
                            value={msgAuthor}
                            onChange={(e) => setMsgAuthor(e.target.value)}
                            placeholder={t.yourNamePlaceholder || "Your Name (e.g. Liliana Mandujano)"}
                            className="text-xs p-3 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-white"
                        />
                        <select 
                            value={msgBranch}
                            onChange={(e) => setMsgBranch(e.target.value)}
                            className="text-xs p-3 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-white font-medium"
                        >
                            {allSiblings.map(s => (
                                <option key={s.id} value={`Branch #${s.order}`}>Branch #{s.order}: {s.name}</option>
                            ))}
                        </select>
                    </div>
                    <textarea 
                        rows="3"
                        required
                        value={msgText}
                        onChange={(e) => setMsgText(e.target.value)}
                        placeholder={t.writeMessagePlaceholder || "Write your message or greeting here..."}
                        className="w-full text-xs p-3 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-white"
                    ></textarea>
                    <div className="flex justify-end">
                        <button 
                            type="submit"
                            className="bg-slate-900 hover:bg-slate-800 text-white font-bold px-5 py-2.5 rounded-xl text-xs shadow transition flex items-center gap-2"
                        >
                            <i className="fa-solid fa-comment-dots"></i>
                            {t.postGreetingBtn || "Post Greeting"}
                        </button>
                    </div>
                </form>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                    {messages.map((msg) => (
                        <div key={msg.id} className="bg-slate-50 border border-slate-200 rounded-2xl p-5 shadow-sm hover:shadow-md transition flex flex-col justify-between">
                            <div>
                                <div className="flex items-center justify-between mb-2">
                                    <span className="text-[10px] font-bold bg-amber-100 text-amber-900 px-2.5 py-0.5 rounded-full border border-amber-200">
                                        {msg.branch}
                                    </span>
                                    <span className="text-[10px] text-slate-400 font-medium">{msg.timestamp}</span>
                                </div>
                                <p className="text-xs text-slate-700 italic leading-relaxed my-2">
                                    "{msg.text}"
                                </p>
                            </div>
                            <div className="pt-3 border-t border-slate-200/60 flex items-center justify-between mt-3">
                                <span className="text-xs font-bold text-slate-900">— {msg.author}</span>
                                <button 
                                    onClick={() => onLikeMessage(msg.id)}
                                    className="text-xs text-rose-500 hover:text-rose-600 font-semibold flex items-center gap-1.5 bg-rose-50 hover:bg-rose-100 px-2.5 py-1 rounded-full transition border border-rose-200"
                                >
                                    <i className="fa-solid fa-heart"></i>
                                    <span>{msg.likes || 0}</span>
                                </button>
                            </div>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

// --- MEMORY LANE VIEW WITH MULTI-UPLOAD, ALBUMS, LIGHTBOX & INLINE EDITING ---
function MemoryLaneView({ memories, onAddMemory, onDeleteMemory, onSetCover, onUpdateMemory, t }) {
    const [showUploadModal, setShowUploadModal] = useState(false);
    const [selectedCategory, setSelectedCategory] = useState('All');
    const [selectedAlbum, setSelectedAlbum] = useState(null);
    const [uploading, setUploading] = useState(false);
    const [uploadProgress, setUploadProgress] = useState(0);
    const [previewPhoto, setPreviewPhoto] = useState(null);

    // Edit Photo State
    const [editingPhoto, setEditingPhoto] = useState(null);
    const [editTitle, setEditTitle] = useState('');
    const [editYear, setEditYear] = useState('');
    const [editCaption, setEditCaption] = useState('');
    const [editSubmittedBy, setEditSubmittedBy] = useState('');

    // Upload Form State
    const [memTitle, setMemTitle] = useState('');
    const [memYear, setMemYear] = useState('2010');
    const [memCategory, setMemCategory] = useState('Reunions');
    const [memAlbumName, setMemAlbumName] = useState('2010 - Third Reunion');
    const [selectedFiles, setSelectedFiles] = useState([]);
    const [memCaption, setMemCaption] = useState('');
    const [memSubmittedBy, setMemSubmittedBy] = useState('');

    const REUNION_ALBUMS = [
        '2002 - First Reunion (Telamar)',
        '2006 - Second Reunion',
        '2010 - Third Reunion',
        '2014 - Fourth Reunion',
        '2018 - Fifth Reunion',
        'Other Past Gatherings'
    ];

    const openEditModal = (photoItem) => {
        setEditingPhoto(photoItem);
        setEditTitle(photoItem.title || '');
        setEditYear(photoItem.year || '');
        setEditCaption(photoItem.caption || '');
        setEditSubmittedBy(photoItem.submittedBy || '');
    };

    const savePhotoEdit = (e) => {
        e.preventDefault();
        if (!editingPhoto) return;

        const updatedFields = {
            title: editTitle.trim() || 'Untitled Photo',
            year: editYear.trim() || 'Vintage',
            caption: editCaption.trim(),
            submittedBy: editSubmittedBy.trim() || 'Family Member'
        };

        onUpdateMemory(editingPhoto.id, updatedFields);

        if (previewPhoto && previewPhoto.id === editingPhoto.id) {
            setPreviewPhoto(prev => ({ ...prev, ...updatedFields }));
        }

        setEditingPhoto(null);
    };

    const handleFileSelection = (e) => {
        const files = Array.from(e.target.files);
        if (!files.length) return;

        const newEntries = files.map(file => ({
            file,
            previewUrl: URL.createObjectURL(file),
            name: file.name
        }));

        setSelectedFiles(prev => [...prev, ...newEntries]);
    };

    const removeSelectedFile = (indexToRemove) => {
        setSelectedFiles(prev => prev.filter((_, idx) => idx !== indexToRemove));
    };

    const submitBatchMemories = async (e) => {
        e.preventDefault();
        if (selectedFiles.length === 0) {
            alert('Please select at least one photo.');
            return;
        }

        setUploading(true);
        setUploadProgress(0);

        try {
            const uploadedMemories = [];
            const total = selectedFiles.length;

            for (let i = 0; i < total; i++) {
                const item = selectedFiles[i];
                let finalUrl = item.previewUrl;

                if (window.storage) {
                    try {
                        const storageRef = window.storage.ref(`memories/${Date.now()}_${i}_${item.file.name}`);
                        const snap = await storageRef.put(item.file);
                        finalUrl = await snap.ref.getDownloadURL();
                    } catch (storageErr) {
                        console.warn("Storage upload failed for item, using base64:", storageErr);
                        finalUrl = await new Promise((resolve) => {
                            const reader = new FileReader();
                            reader.onload = (ev) => resolve(ev.target.result);
                            reader.readAsDataURL(item.file);
                        });
                    }
                } else {
                    finalUrl = await new Promise((resolve) => {
                        const reader = new FileReader();
                        reader.onload = (ev) => resolve(ev.target.result);
                        reader.readAsDataURL(item.file);
                    });
                }

                const displayTitle = total === 1 
                    ? (memTitle.trim() || item.name.replace(/\.[^/.]+$/, ''))
                    : (memTitle.trim() ? `${memTitle.trim()} (${i + 1}/${total})` : item.name.replace(/\.[^/.]+$/, ''));

                uploadedMemories.push({
                    title: displayTitle,
                    year: memYear,
                    category: memCategory,
                    album: memCategory === 'Reunions' ? (memAlbumName || '2010 - Third Reunion') : null,
                    photo: finalUrl,
                    caption: memCaption,
                    submittedBy: memSubmittedBy || 'Family Member'
                });

                setUploadProgress(Math.round(((i + 1) / total) * 100));
            }

            await onAddMemory(uploadedMemories);

            setSelectedFiles([]);
            setMemTitle('');
            setMemCaption('');
            setMemSubmittedBy('');
            setUploading(false);
            setUploadProgress(0);
            setShowUploadModal(false);

        } catch (err) {
            console.error("Batch upload failed:", err);
            setUploading(false);
            alert("Error during batch upload.");
        }
    };

    const sortedReunionAlbums = useMemo(() => {
        const map = {};
        memories.filter(m => m.category === 'Reunions').forEach(item => {
            const albumKey = item.album || `${item.year || '2002'} Reunion`;
            if (!map[albumKey]) {
                const match = albumKey.match(/\b(19\d\d|20\d\d)\b/);
                const extractedYear = match ? parseInt(match[0], 10) : parseInt(item.year || '2002', 10);

                map[albumKey] = {
                    name: albumKey,
                    year: item.year || (match ? match[0] : '2002'),
                    numericYear: extractedYear,
                    coverPhoto: item.photo,
                    items: []
                };
            }
            map[albumKey].items.push(item);
        });

        Object.values(map).forEach(album => {
            const explicitCover = album.items.find(item => item.isCover);
            if (explicitCover) {
                album.coverPhoto = explicitCover.photo;
            } else if (album.items.length > 0) {
                album.coverPhoto = album.items[0].photo;
            }
        });

        return Object.values(map).sort((a, b) => a.numericYear - b.numericYear);
    }, [memories]);

    return (
        <div className="space-y-8">
            {/* HERO HEADER */}
            <div className="bg-gradient-to-r from-slate-900 via-caribbean-dark to-tropical-950 text-white rounded-3xl p-8 shadow-xl flex flex-col md:flex-row items-center justify-between gap-6">
                <div>
                    <span className="px-3 py-1 bg-pink-500/20 text-pink-300 border border-pink-500/30 text-xs font-bold rounded-full uppercase tracking-wider">
                        {t.memoryTag || "VINTAGE FAMILY ARCHIVE"}
                    </span>
                    <h2 className="text-2xl sm:text-4xl font-extrabold font-serif-title mt-2">
                        {t.memoryTitle || "Memory Lane Photo Gallery"}
                    </h2>
                    <p className="text-tropical-200 text-sm mt-2 max-w-xl">
                        {t.memoryDesc || "Relive precious moments, historic reunions, and cherished vintage photographs of the Mandujano family."}
                    </p>
                </div>
                <button 
                    onClick={() => {
                        if (selectedAlbum) {
                            setMemCategory('Reunions');
                            setMemAlbumName(selectedAlbum);
                            const yearMatch = selectedAlbum.match(/\b(19\d\d|20\d\d)\b/);
                            if (yearMatch) setMemYear(yearMatch[0]);
                        } else if (selectedCategory === 'Vintage' || selectedCategory === 'Milestones') {
                            setMemCategory(selectedCategory);
                        }
                        setSelectedFiles([]);
                        setShowUploadModal(true);
                    }}
                    className="shrink-0 bg-gradient-to-r from-amber-400 to-amber-500 text-slate-900 font-bold px-5 py-3 rounded-2xl shadow-lg transition text-xs uppercase tracking-wider flex items-center gap-2"
                >
                    <i className="fa-solid fa-cloud-arrow-up"></i> {selectedAlbum ? `Upload Photos to ${selectedAlbum}` : (t.addMemoryBtn || "Upload Photos")}
                </button>
            </div>

            {/* CATEGORY TABS */}
            <div className="flex items-center space-x-2 overflow-x-auto pb-2">
                {['All', 'Reunions', 'Vintage', 'Milestones'].map(cat => (
                    <button
                        key={cat}
                        onClick={() => {
                            setSelectedCategory(cat);
                            setSelectedAlbum(null);
                        }}
                        className={`px-4 py-2 rounded-xl text-xs font-bold transition whitespace-nowrap ${
                            selectedCategory === cat
                                ? 'bg-tropical-600 text-white shadow'
                                : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
                        }`}
                    >
                        {cat === 'All' ? (t.allPhotos || 'All Photos') : `${cat} ${cat === 'Reunions' ? 'Albums' : 'Photos'}`}
                    </button>
                ))}
            </div>

            {/* VIEW A: REUNIONS FOLDERS VIEW */}
            {selectedCategory === 'Reunions' && !selectedAlbum && (
                <div className="space-y-4">
                    <div className="flex items-center justify-between">
                        <h3 className="text-lg font-bold font-serif-title text-slate-900 flex items-center gap-2">
                            <i className="fa-solid fa-folder-open text-amber-500"></i>
                            Reunion Photo Albums
                        </h3>
                        <span className="text-xs text-slate-500">{sortedReunionAlbums.length} Albums Recorded</span>
                    </div>

                    {sortedReunionAlbums.length === 0 ? (
                        <div className="text-center py-12 bg-white rounded-3xl border-2 border-dashed border-slate-200">
                            <i className="fa-solid fa-folder-plus text-4xl text-slate-300 mb-2"></i>
                            <p className="text-slate-600 font-semibold text-sm">No reunion albums created yet.</p>
                            <p className="text-xs text-slate-400 mt-1">Click 'Upload Photos' above to batch drop pictures into your first album!</p>
                        </div>
                    ) : (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                            {sortedReunionAlbums.map(album => (
                                <div 
                                    key={album.name}
                                    onClick={() => setSelectedAlbum(album.name)}
                                    className="bg-white border-2 border-slate-200 hover:border-tropical-500 rounded-3xl overflow-hidden shadow-sm hover:shadow-xl transition-all cursor-pointer group flex flex-col justify-between"
                                >
                                    <div className="relative h-56 bg-slate-800 overflow-hidden">
                                        <img 
                                            src={album.coverPhoto} 
                                            alt={album.name} 
                                            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500 opacity-90 group-hover:opacity-100" 
                                        />
                                        <div className="absolute inset-0 bg-gradient-to-t from-slate-950 via-slate-950/30 to-transparent"></div>
                                        
                                        <div className="absolute top-3 left-3 bg-amber-400 text-slate-900 text-xs font-bold px-3 py-1 rounded-full shadow">
                                            <i className="fa-solid fa-folder mr-1.5"></i> Album
                                        </div>

                                        <div className="absolute top-3 right-3 bg-slate-900/80 backdrop-blur text-white text-[11px] font-bold px-2.5 py-1 rounded-full border border-white/20">
                                            <i className="fa-solid fa-images mr-1"></i> {album.items.length} {album.items.length === 1 ? 'Photo' : 'Photos'}
                                        </div>

                                        <div className="absolute bottom-3 left-4 right-4">
                                            <h4 className="font-bold text-white text-lg font-serif-title leading-snug drop-shadow">
                                                {album.name}
                                            </h4>
                                            <span className="text-xs text-tropical-200">Year {album.year}</span>
                                        </div>
                                    </div>

                                    <div className="p-4 bg-slate-50 flex items-center justify-between text-xs font-bold text-tropical-700 group-hover:text-tropical-900 border-t border-slate-200">
                                        <span>Open Reunion Album &rarr;</span>
                                        <i className="fa-solid fa-arrow-right text-[10px] transform group-hover:translate-x-1 transition-transform"></i>
                                    </div>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* VIEW B: INSIDE A SPECIFIC REUNION ALBUM */}
            {selectedCategory === 'Reunions' && selectedAlbum && (
                <div className="space-y-6">
                    <div className="bg-white rounded-2xl p-5 shadow-sm border border-slate-200 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
                        <div className="flex items-center space-x-3">
                            <button 
                                onClick={() => setSelectedAlbum(null)}
                                className="bg-slate-100 hover:bg-slate-200 text-slate-700 px-3.5 py-2 rounded-xl text-xs font-bold transition flex items-center gap-1.5"
                            >
                                <i className="fa-solid fa-arrow-left"></i> All Albums
                            </button>
                            <div>
                                <h3 className="text-xl font-bold font-serif-title text-slate-900">{selectedAlbum}</h3>
                                <p className="text-xs text-slate-500">
                                    {sortedReunionAlbums.find(a => a.name === selectedAlbum)?.items.length || 0} photos saved in this album
                                </p>
                            </div>
                        </div>

                        <button 
                            onClick={() => {
                                setMemCategory('Reunions');
                                setMemAlbumName(selectedAlbum);
                                const yearMatch = selectedAlbum.match(/\b(19\d\d|20\d\d)\b/);
                                if (yearMatch) setMemYear(yearMatch[0]);
                                setSelectedFiles([]);
                                setShowUploadModal(true);
                            }}
                            className="bg-tropical-600 hover:bg-tropical-700 text-white text-xs font-bold px-4 py-2 rounded-xl transition shadow flex items-center gap-1.5"
                        >
                            <i className="fa-solid fa-cloud-arrow-up"></i> Upload Photos in Masse
                        </button>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                        {(sortedReunionAlbums.find(a => a.name === selectedAlbum)?.items || []).map(item => (
                            <div 
                                key={item.id} 
                                onClick={() => setPreviewPhoto(item)}
                                className="bg-white border border-slate-200 rounded-3xl overflow-hidden shadow-sm hover:shadow-xl transition-all card-glow flex flex-col cursor-pointer relative group"
                            >
                                <div className="relative h-64 bg-slate-100 overflow-hidden">
                                    <img 
                                        src={item.photo} 
                                        alt={item.title} 
                                        className="w-full h-full object-cover hover:scale-105 transition-transform duration-500" 
                                    />
                                    <div className="absolute top-3 left-3 bg-slate-900/80 backdrop-blur text-amber-300 text-xs font-bold px-3 py-1 rounded-full border border-amber-400/30">
                                        <i className="fa-regular fa-calendar-check mr-1"></i> {item.year}
                                    </div>
                                    
                                    {/* Action Buttons: Edit, Set Cover & Delete */}
                                    <div className="absolute top-3 right-3 flex items-center space-x-1.5">
                                        <button
                                            type="button"
                                            title="Edit caption & details"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                openEditModal(item);
                                            }}
                                            className="w-8 h-8 rounded-full bg-slate-900/80 hover:bg-tropical-600 text-slate-300 hover:text-white border border-white/20 flex items-center justify-center transition shadow"
                                        >
                                            <i className="fa-solid fa-pen text-xs"></i>
                                        </button>
                                        <button
                                            type="button"
                                            title={item.isCover ? "Current Album Cover" : "Set as Album Cover"}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onSetCover && onSetCover(selectedAlbum, item.id);
                                            }}
                                            className={`w-8 h-8 rounded-full border border-white/20 flex items-center justify-center transition shadow ${
                                                item.isCover 
                                                    ? 'bg-amber-400 text-slate-900 font-bold' 
                                                    : 'bg-slate-900/80 hover:bg-amber-400 hover:text-slate-900 text-slate-300'
                                            }`}
                                        >
                                            <i className="fa-solid fa-star text-xs"></i>
                                        </button>
                                        <button
                                            type="button"
                                            title="Delete photo"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onDeleteMemory(item.id);
                                            }}
                                            className="w-8 h-8 rounded-full bg-slate-900/80 hover:bg-rose-600 text-slate-300 hover:text-white border border-white/20 flex items-center justify-center transition shadow"
                                        >
                                            <i className="fa-solid fa-trash text-xs"></i>
                                        </button>
                                    </div>
                                </div>
                                <div className="p-5 flex-1 flex flex-col justify-between space-y-3">
                                    <div>
                                        <h4 className="font-bold text-slate-900 text-base font-serif-title">{item.title}</h4>
                                        {item.caption && <p className="text-xs text-slate-600 italic mt-1 leading-relaxed">"{item.caption}"</p>}
                                    </div>
                                    <div className="pt-3 border-t border-slate-100 text-[11px] text-slate-400 flex items-center justify-between">
                                        <span>By: <strong className="text-slate-700">{item.submittedBy}</strong></span>
                                        <i className="fa-solid fa-magnifying-glass-plus text-slate-400 hover:text-tropical-600"></i>
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {/* VIEW C: FLAT GRID FOR ALL / VINTAGE / MILESTONES */}
            {selectedCategory !== 'Reunions' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
                    {memories
                        .filter(m => selectedCategory === 'All' || m.category === selectedCategory)
                        .map(item => (
                            <div 
                                key={item.id} 
                                onClick={() => setPreviewPhoto(item)}
                                className="bg-white border border-slate-200 rounded-3xl overflow-hidden shadow-sm hover:shadow-xl transition-all card-glow flex flex-col cursor-pointer relative group"
                            >
                                <div className="relative h-64 bg-slate-100 overflow-hidden">
                                    <img 
                                        src={item.photo} 
                                        alt={item.title} 
                                        className="w-full h-full object-cover hover:scale-105 transition-transform duration-500" 
                                    />
                                    <div className="absolute top-3 left-3 bg-slate-900/80 backdrop-blur text-amber-300 text-xs font-bold px-3 py-1 rounded-full border border-amber-400/30">
                                        <i className="fa-regular fa-calendar-check mr-1"></i> {item.year}
                                    </div>
                                    <div className="absolute top-3 right-20 bg-tropical-600/90 backdrop-blur text-white text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wider">
                                        {item.category}
                                    </div>
                                    
                                    {/* Action Buttons: Edit & Delete */}
                                    <div className="absolute top-3 right-3 flex items-center space-x-1.5">
                                        <button
                                            type="button"
                                            title="Edit caption & details"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                openEditModal(item);
                                            }}
                                            className="w-8 h-8 rounded-full bg-slate-900/80 hover:bg-tropical-600 text-slate-300 hover:text-white border border-white/20 flex items-center justify-center transition shadow"
                                        >
                                            <i className="fa-solid fa-pen text-xs"></i>
                                        </button>
                                        <button
                                            type="button"
                                            title="Delete photo"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                onDeleteMemory(item.id);
                                            }}
                                            className="w-8 h-8 rounded-full bg-slate-900/80 hover:bg-rose-600 text-slate-300 hover:text-white border border-white/20 flex items-center justify-center transition shadow"
                                        >
                                            <i className="fa-solid fa-trash text-xs"></i>
                                        </button>
                                    </div>
                                </div>
                                <div className="p-5 flex-1 flex flex-col justify-between space-y-3">
                                    <div>
                                        <h4 className="font-bold text-slate-900 text-base font-serif-title">{item.title}</h4>
                                        {item.caption && <p className="text-xs text-slate-600 italic mt-1 leading-relaxed">"{item.caption}"</p>}
                                    </div>
                                    <div className="pt-3 border-t border-slate-100 text-[11px] text-slate-400 flex items-center justify-between">
                                        <span>By: <strong className="text-slate-700">{item.submittedBy}</strong></span>
                                        <i className="fa-solid fa-magnifying-glass-plus text-slate-400 hover:text-tropical-600"></i>
                                    </div>
                                </div>
                            </div>
                        ))}
                </div>
            )}

            {/* LIGHTBOX MODAL WITH FULL EDIT BUTTON */}
            {previewPhoto && (
                <div 
                    className="fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-md flex items-center justify-center p-4"
                    onClick={() => setPreviewPhoto(null)}
                >
                    <div 
                        className="max-w-3xl w-full bg-slate-900 text-white rounded-3xl overflow-hidden shadow-2xl border border-slate-800"
                        onClick={(e) => e.stopPropagation()}
                    >
                        <div className="relative max-h-[70vh] bg-black flex items-center justify-center">
                            <img src={previewPhoto.photo} alt={previewPhoto.title} className="max-h-[70vh] w-auto object-contain" />
                            <div className="absolute top-4 right-4 flex items-center space-x-2">
                                <button 
                                    title="Edit caption & story"
                                    onClick={() => openEditModal(previewPhoto)}
                                    className="bg-tropical-600/90 hover:bg-tropical-700 text-white w-9 h-9 rounded-full flex items-center justify-center transition border border-white/20 shadow"
                                >
                                    <i className="fa-solid fa-pen text-xs"></i>
                                </button>
                                <button 
                                    title="Delete photo"
                                    onClick={() => {
                                        onDeleteMemory(previewPhoto.id);
                                        setPreviewPhoto(null);
                                    }}
                                    className="bg-rose-600/90 hover:bg-rose-700 text-white w-9 h-9 rounded-full flex items-center justify-center transition border border-white/20 shadow"
                                >
                                    <i className="fa-solid fa-trash text-xs"></i>
                                </button>
                                <button 
                                    onClick={() => setPreviewPhoto(null)}
                                    className="bg-slate-900/80 hover:bg-slate-800 text-white w-9 h-9 rounded-full flex items-center justify-center border border-white/20 shadow"
                                >
                                    <i className="fa-solid fa-xmark"></i>
                                </button>
                            </div>
                        </div>
                        <div className="p-6 space-y-2">
                            <div className="flex items-center justify-between">
                                <h3 className="text-xl font-bold font-serif-title text-white">{previewPhoto.title}</h3>
                                <span className="text-xs bg-amber-400 text-slate-900 font-bold px-2.5 py-0.5 rounded-full">{previewPhoto.year}</span>
                            </div>
                            {previewPhoto.caption ? (
                                <p className="text-sm text-slate-300 italic leading-relaxed whitespace-pre-line">{previewPhoto.caption}</p>
                            ) : (
                                <p className="text-xs text-slate-500 italic">No caption added yet. Click the pencil icon above to write who is in this photo!</p>
                            )}
                            <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-xs text-slate-400">
                                <span>Submitted by: <strong className="text-slate-200">{previewPhoto.submittedBy}</strong></span>
                                <button 
                                    onClick={() => openEditModal(previewPhoto)}
                                    className="text-amber-400 hover:text-amber-300 font-semibold underline flex items-center gap-1"
                                >
                                    <i className="fa-solid fa-pen"></i> Edit Caption
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            )}

            {/* EDIT PHOTO DETAILS MODAL */}
            {editingPhoto && (
                <div className="fixed inset-0 z-50 bg-slate-900/80 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200 animate-in fade-in zoom-in duration-150">
                        <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
                            <h3 className="text-lg font-bold text-slate-900 font-serif-title flex items-center gap-2">
                                <i className="fa-solid fa-pen-to-square text-tropical-600"></i> Edit Photo Information
                            </h3>
                            <button 
                                onClick={() => setEditingPhoto(null)}
                                className="text-slate-400 hover:text-slate-600 text-lg"
                            >
                                <i className="fa-solid fa-xmark"></i>
                            </button>
                        </div>

                        <form onSubmit={savePhotoEdit} className="space-y-4">
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Photo Title</label>
                                <input 
                                    type="text" 
                                    required
                                    value={editTitle}
                                    onChange={(e) => setEditTitle(e.target.value)}
                                    placeholder="e.g. Carlos and Siblings at Family Dinner"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>

                            <div className="grid grid-cols-2 gap-3">
                                <div>
                                    <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Year</label>
                                    <input 
                                        type="text" 
                                        required
                                        value={editYear}
                                        onChange={(e) => setEditYear(e.target.value)}
                                        placeholder="e.g. 1982"
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                    />
                                </div>
                                <div>
                                    <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Contributor</label>
                                    <input 
                                        type="text" 
                                        value={editSubmittedBy}
                                        onChange={(e) => setEditSubmittedBy(e.target.value)}
                                        placeholder="e.g. Celeo Mandujano"
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                    />
                                </div>
                            </div>

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                                    Caption & People in Photo
                                </label>
                                <textarea 
                                    rows="4"
                                    value={editCaption}
                                    onChange={(e) => setEditCaption(e.target.value)}
                                    placeholder="Add names of people from left to right, location, or the story behind this photo..."
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                ></textarea>
                            </div>

                            <div className="flex justify-end space-x-2 pt-2">
                                <button 
                                    type="button"
                                    onClick={() => setEditingPhoto(null)}
                                    className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200"
                                >
                                    Cancel
                                </button>
                                <button 
                                    type="submit"
                                    className="px-5 py-2 rounded-xl text-xs font-bold text-white bg-tropical-600 hover:bg-tropical-700 shadow"
                                >
                                    Save Changes
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* BATCH UPLOAD MODAL */}
            {showUploadModal && (
                <div className="fixed inset-0 z-50 bg-slate-900/80 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white rounded-3xl max-w-lg w-full p-6 shadow-2xl border border-slate-200">
                        <div className="flex items-center justify-between border-b border-slate-100 pb-3 mb-4">
                            <h3 className="text-lg font-bold text-slate-900 font-serif-title flex items-center gap-2">
                                <i className="fa-solid fa-images text-pink-500"></i> Batch Upload Photos
                            </h3>
                            <button 
                                disabled={uploading}
                                onClick={() => setShowUploadModal(false)}
                                className="text-slate-400 hover:text-slate-600 text-lg"
                            >
                                <i className="fa-solid fa-xmark"></i>
                            </button>
                        </div>

                        <form onSubmit={submitBatchMemories} className="space-y-4">
                            <div className="grid grid-cols-2 gap-3">
                                <div>
                                    <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Category</label>
                                    <select 
                                        value={memCategory}
                                        onChange={(e) => setMemCategory(e.target.value)}
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-white font-medium"
                                    >
                                        <option value="Reunions">Reunion Album</option>
                                        <option value="Vintage">Vintage</option>
                                        <option value="Milestones">Milestones</option>
                                    </select>
                                </div>
                                <div>
                                    <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Year Taken</label>
                                    <input 
                                        type="text" 
                                        required
                                        value={memYear}
                                        onChange={(e) => setMemYear(e.target.value)}
                                        placeholder="e.g. 2010"
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                    />
                                </div>
                            </div>

                            {memCategory === 'Reunions' && (
                                <div>
                                    <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                                        Reunion Album Target Folder
                                    </label>
                                    <input 
                                        type="text" 
                                        list="reunion-album-suggestions"
                                        value={memAlbumName}
                                        onChange={(e) => setMemAlbumName(e.target.value)}
                                        placeholder="e.g. 2010 - Third Reunion"
                                        className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none bg-amber-50/50 font-semibold text-slate-900"
                                    />
                                    <datalist id="reunion-album-suggestions">
                                        {REUNION_ALBUMS.map(alb => <option key={alb} value={alb} />)}
                                    </datalist>
                                </div>
                            )}

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                                    Base Title (Optional)
                                </label>
                                <input 
                                    type="text" 
                                    value={memTitle}
                                    onChange={(e) => setMemTitle(e.target.value)}
                                    placeholder="e.g. La Ensenada Beach Activities"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                                <p className="text-[10px] text-slate-400 mt-0.5">Leave blank to automatically use image filenames.</p>
                            </div>

                            {/* MULTI-FILE PICKER */}
                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                                    Select Images (Pick Multiple Files)
                                </label>
                                <input 
                                    type="file" 
                                    accept="image/*" 
                                    multiple
                                    disabled={uploading}
                                    onChange={handleFileSelection}
                                    className="w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-4 file:rounded-xl file:border-0 file:text-xs file:font-semibold file:bg-tropical-50 file:text-tropical-700 hover:file:bg-tropical-100 cursor-pointer"
                                />

                                {/* THUMBNAIL QUEUE PREVIEW */}
                                {selectedFiles.length > 0 && (
                                    <div className="mt-3 p-3 bg-slate-50 border border-slate-200 rounded-2xl">
                                        <div className="flex items-center justify-between text-xs font-bold text-slate-700 mb-2">
                                            <span>{selectedFiles.length} photo(s) selected</span>
                                            <button 
                                                type="button" 
                                                onClick={() => setSelectedFiles([])}
                                                className="text-rose-600 hover:underline text-[11px]"
                                            >
                                                Clear All
                                            </button>
                                        </div>
                                        <div className="grid grid-cols-4 gap-2 max-h-40 overflow-y-auto custom-scrollbar p-1">
                                            {selectedFiles.map((f, index) => (
                                                <div key={index} className="relative group rounded-lg overflow-hidden border border-slate-300 aspect-square bg-slate-200">
                                                    <img src={f.previewUrl} alt="queue preview" className="w-full h-full object-cover" />
                                                    <button
                                                        type="button"
                                                        onClick={() => removeSelectedFile(index)}
                                                        className="absolute top-1 right-1 bg-rose-600 text-white rounded-full w-4 h-4 flex items-center justify-center text-[10px] opacity-90 group-hover:opacity-100"
                                                    >
                                                        &times;
                                                    </button>
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {/* UPLOAD PROGRESS BAR */}
                                {uploading && (
                                    <div className="mt-3 space-y-1">
                                        <div className="flex justify-between text-xs font-bold text-tropical-700">
                                            <span>Uploading photos...</span>
                                            <span>{uploadProgress}%</span>
                                        </div>
                                        <div className="w-full bg-slate-200 rounded-full h-2 overflow-hidden">
                                            <div 
                                                className="bg-tropical-600 h-2 transition-all duration-300"
                                                style={{ width: `${uploadProgress}%` }}
                                            ></div>
                                        </div>
                                    </div>
                                )}
                            </div>

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Caption / Story Description (Applied to all)</label>
                                <textarea 
                                    rows="2"
                                    value={memCaption}
                                    onChange={(e) => setMemCaption(e.target.value)}
                                    placeholder="Shared context or story about this batch..."
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                ></textarea>
                            </div>

                            <div>
                                <label className="block text-xs font-bold text-slate-700 uppercase mb-1">Your Name (Contributor)</label>
                                <input 
                                    type="text" 
                                    value={memSubmittedBy}
                                    onChange={(e) => setMemSubmittedBy(e.target.value)}
                                    placeholder="e.g. Celeo Mandujano"
                                    className="w-full text-xs p-2.5 rounded-xl border border-slate-300 focus:ring-2 focus:ring-tropical-500 outline-none"
                                />
                            </div>

                            <div className="flex justify-end space-x-2 pt-2">
                                <button 
                                    type="button"
                                    disabled={uploading}
                                    onClick={() => setShowUploadModal(false)}
                                    className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-600 bg-slate-100 hover:bg-slate-200"
                                >
                                    Cancel
                                </button>
                                <button 
                                    type="submit"
                                    disabled={uploading || selectedFiles.length === 0}
                                    className={`px-5 py-2 rounded-xl text-xs font-bold text-white shadow flex items-center gap-2 ${
                                        uploading || selectedFiles.length === 0
                                            ? 'bg-slate-400 cursor-not-allowed'
                                            : 'bg-tropical-600 hover:bg-tropical-700'
                                    }`}
                                >
                                    <i className="fa-solid fa-cloud-arrow-up"></i>
                                    <span>Upload {selectedFiles.length > 0 ? `${selectedFiles.length} Photos` : 'Photos'}</span>
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}
        </div>
    );
}

// --- SCHEDULE OF EVENTS VIEW ---
function ScheduleView({ t, lang }) {
    const [selectedDay, setSelectedDay] = useState('all');

    const scheduleData = useMemo(() => [
        {
            day: 'dec30',
            date: lang === 'es' ? 'Jueves, 30 de Dic, 2027' : 'Thursday, Dec 30, 2027',
            title: lang === 'es' ? 'Recepción de Bienvenida y Llegada a la Playa' : 'Welcome Reception & Beach Arrival',
            icon: 'fa-cocktail',
            badge: lang === 'es' ? 'Día 1' : 'Day 1',
            events: [
                { time: '02:00 PM – 05:00 PM', title: lang === 'es' ? 'Registro en el Resort y Entrega de Kits de Bienvenida' : 'Resort Check-In & Welcome Kit Registration', desc: lang === 'es' ? 'Recoja sus camisetas oficiales, gorras y llaves de habitación en el lobby de La Ensenada.' : 'Pick up your official family T-shirts, caps, and room keys at La Ensenada Lobby.', location: lang === 'es' ? 'Lobby Principal' : 'Main Lobby' },
                { time: '06:00 PM – 08:30 PM', title: lang === 'es' ? 'Coctel Rompehielos al Atardecer y Buffet Hondureño' : 'Sunset Icebreaker Cocktail & Honduran Buffet', desc: lang === 'es' ? 'Brindis de bienvenida por la Abuela Olga Mandujano, tambores Garífunas en vivo y buffet frente al mar.' : 'Welcome toast by Abuela Olga Mandujano, and oceanfront buffet.', location: lang === 'es' ? 'Terraza Palapa Atardecer' : 'Palapa Sunset Deck' },
                { time: '08:30 PM – 10:30 PM', title: lang === 'es' ? 'Juegos de Trivia Familiar' : 'Family Trivia & Icebreaker Games', desc: lang === 'es' ? '¡Trivia divertida conectando primos y probando conocimientos de la historia familiar Mandujano!' : 'Fun trivia matching cousins and testing knowledge of Mandujano family history!', location: lang === 'es' ? 'Pabellón de la Playa' : 'Beach Pavilion' }
            ]
        },
        {
            day: 'dec31',
            date: lang === 'es' ? 'Viernes, 31 de Dic, 2027' : 'Friday, Dec 31, 2027',
            title: lang === 'es' ? 'Cena de Gala y Celebración de Fin de Año' : 'Gala Dinner & New Year’s Eve Celebration',
            icon: 'fa-champagne-glasses',
            badge: lang === 'es' ? 'Día 2' : 'Day 2',
            events: [
                { time: '08:00 AM – 10:00 AM', title: lang === 'es' ? 'Buffet de Desayuno Tropical Familiar' : 'Family Tropical Breakfast Buffet', desc: lang === 'es' ? 'Comience el día juntos con frutas frescas, baleadas, café y jugos tropicales.' : 'Start the day together with fresh fruit, baleadas, coffee, and tropical juices.', location: lang === 'es' ? 'Restaurante Las Carabelas' : 'Las Carabelas Restaurant' },
                { time: '10:30 AM – 12:00 PM', title: lang === 'es' ? 'Sesión de Fotos Grupales por Generación' : 'Generation Group Photo Shoot', desc: lang === 'es' ? 'Fotos profesionales tomadas por generaciones (1ra, 2da, 3ra, 4ta gen). ¡Vestir de blanco y turquesa!' : 'Professional photos taken by generation wings (1st, 2nd, 3rd, 4th gen). Wear matching white/teal attire!', location: lang === 'es' ? 'Muelle del Mar' : 'Ocean Pier' },
                { time: '01:30 PM – 05:30 PM', title: lang === 'es' ? 'Abierto / Playa / Piscina' : 'Open Time / Beach / Pool', desc: lang === 'es' ? 'Diviertete en Familia!' : 'Have fun with Family!', location: lang === 'es' ? 'Gran Salón de Eventos' : 'Grand Ballroom' },
                { time: '07:30 PM – 12:00 AM', title: lang === 'es' ? 'Cena de Gala Oficial de la Reunión Mandujano' : 'Official Mandujano Reunion Gala Dinner', desc: lang === 'es' ? 'Cena formal, ceremonia de premios familiares, video tributo y brindis con champaña a medianoche.' : 'Formal dinner, family awards ceremony, video tribute, and champagne toast as the clock strikes midnight!', location: lang === 'es' ? 'Gran Salón de Eventos' : 'Grand Ballroom' }
            ]
        },
        {
            day: 'jan1',
            date: lang === 'es' ? 'Sábado, 1 de Enero, 2028' : 'Saturday, Jan 1, 2028',
            title: lang === 'es' ? 'Día de Playa de Año Nuevo y Olímpiadas Familiares' : 'New Year’s Beach Day & Family Olympics',
            icon: 'fa-volleyball',
            badge: lang === 'es' ? 'Día 3' : 'Day 3',
            events: [
                { time: '11:00 AM – 03:00 PM', title: lang === 'es' ? 'Olímpiadas Playeras Mandujano y Parque Acuático' : 'Mandujano Family Beach Olympics & Waterpark', desc: lang === 'es' ? 'Torneo de voleibol, búsqueda del tesoro para niños, juego de la cuerda y fiesta en la piscina.' : 'Volleyball tournament, kids treasure hunt, tug-of-war, and pool party.', location: lang === 'es' ? 'Frente a la Playa' : 'La Ensenada Beachfront' },
                { time: '06:00 PM – 09:00 PM', title: lang === 'es' ? 'BBQ Caribeño y Fogata con Guitarra' : 'Caribbean BBQ & Campfire Sing-Along', desc: lang === 'es' ? 'Parrillada de mariscos frescos, fogata con guitarra acústica e historias contadas por la Abuela Olga.' : 'Fresh seafood BBQ grill, acoustic guitar campfire, and storytelling by Abuela Olga.', location: lang === 'es' ? 'Área de Fogata en la Playa' : 'Beach Bonfire Area' }
            ]
        },
        {
            day: 'jan2',
            date: lang === 'es' ? 'Domingo, 2 de Enero, 2028' : 'Sunday, Jan 2, 2028',
            title: lang === 'es' ? 'Desayuno de Despedida y Bendición Final' : 'Farewell Breakfast & Closing Blessing',
            icon: 'fa-heart-circle-check',
            badge: lang === 'es' ? 'Día 4' : 'Day 4',
            events: [
                { time: '08:30 AM – 11:00 AM', title: lang === 'es' ? 'Brunch de Despedida y Bendición de la Abuela' : 'Farewell Brunch & Abuela’s Closing Blessing', desc: lang === 'es' ? 'Oración grupal de cierre, intercambio de fotos y abrazos de despedida antes del check-out.' : 'Closing group prayer, photo exchange, and farewell warm hugs before check-out.', location: lang === 'es' ? 'Comedor Principal' : 'Grand Dining Deck' }
            ]
        }
    ], [lang]);

    const filteredSchedule = useMemo(() => {
        if (selectedDay === 'all') return scheduleData;
        return scheduleData.filter(s => s.day === selectedDay);
    }, [selectedDay, scheduleData]);

    return (
        <div className="space-y-8">
            <div className="bg-gradient-to-r from-slate-900 via-tropical-900 to-caribbean-dark text-white rounded-3xl p-8 shadow-xl">
                <span className="px-3 py-1 bg-amber-400 text-slate-900 text-xs font-bold rounded-full uppercase tracking-wider">
                    {t.timelineTag || "Interactive Event Timeline"}
                </span>
                <h2 className="text-2xl sm:text-4xl font-extrabold font-serif-title mt-2">
                    {t.scheduleTitle}
                </h2>
                <p className="text-tropical-200 text-sm mt-2 max-w-2xl">
                    {t.scheduleDesc}
                </p>
            </div>

            <div className="flex items-center space-x-2 overflow-x-auto pb-2">
                <button
                    onClick={() => setSelectedDay('all')}
                    className={`px-4 py-2 rounded-xl text-xs font-bold transition whitespace-nowrap ${
                        selectedDay === 'all'
                            ? 'bg-tropical-600 text-white shadow'
                            : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
                    }`}
                >
                    {t.allDaysBtn || "All Days (Dec 30 – Jan 2)"}
                </button>
                {scheduleData.map(s => (
                    <button
                        key={s.day}
                        onClick={() => setSelectedDay(s.day)}
                        className={`px-4 py-2 rounded-xl text-xs font-bold transition whitespace-nowrap flex items-center gap-1.5 ${
                            selectedDay === s.day
                                ? 'bg-tropical-600 text-white shadow'
                                : 'bg-white text-slate-600 hover:bg-slate-100 border border-slate-200'
                        }`}
                    >
                        <i className={`fa-solid ${s.icon}`}></i>
                        <span>{s.badge}: {s.date.split(',')[1]}</span>
                    </button>
                ))}
            </div>

            <div className="space-y-8">
                {filteredSchedule.map(dayItem => (
                    <div key={dayItem.day} className="bg-white border border-slate-200 rounded-3xl p-6 sm:p-8 shadow-sm">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-4 border-b border-slate-100 gap-2 mb-6">
                            <div className="flex items-center space-x-3">
                                <div className="w-12 h-12 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center text-xl font-bold">
                                    <i className={`fa-solid ${dayItem.icon}`}></i>
                                </div>
                                <div>
                                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-700 bg-amber-50 px-2.5 py-0.5 rounded-full border border-amber-200">
                                        {dayItem.badge}
                                    </span>
                                    <h3 className="text-xl font-bold font-serif-title text-slate-900 mt-0.5">{dayItem.title}</h3>
                                </div>
                            </div>
                            <span className="text-xs font-semibold text-slate-500 bg-slate-100 px-3 py-1 rounded-lg self-start sm:self-auto">
                                <i className="fa-regular fa-calendar mr-1"></i> {dayItem.date}
                            </span>
                        </div>

                        <div className="space-y-4 relative border-l-2 border-tropical-200 pl-6 ml-4">
                            {dayItem.events.map((evt, idx) => (
                                <div key={idx} className="relative bg-slate-50 border border-slate-200 rounded-2xl p-4 hover:border-tropical-400 transition">
                                    <div className="absolute -left-[31px] top-4 w-4 h-4 rounded-full bg-tropical-500 border-4 border-white shadow"></div>
                                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-1">
                                        <h4 className="font-bold text-slate-900 text-sm sm:text-base">{evt.title}</h4>
                                        <span className="text-xs font-bold text-tropical-700 bg-tropical-100 px-2.5 py-0.5 rounded-full self-start sm:self-auto">
                                            <i className="fa-regular fa-clock mr-1"></i> {evt.time}
                                        </span>
                                    </div>
                                    <p className="text-xs text-slate-600 mb-2">{evt.desc}</p>
                                    <div className="text-[11px] text-slate-500 font-semibold flex items-center gap-1">
                                        <i className="fa-solid fa-location-dot text-amber-500"></i>
                                        <span>Location: {evt.location}</span>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
}

// --- SOUVENIRS & REUNION APPAREL VIEW (INCLUDED / COMPLIMENTARY) ---
function MerchView({ familyData, showToast, t }) {
    const [cart, setCart] = useState([]);
    const [selectedBranch, setSelectedBranch] = useState('Branch #1: Camilo Mandujano');

    const merchItems = [
        {
            id: 'tshirt-teal',
            name: 'Official Reunion T-Shirt (Caribbean Teal)',
            icon: 'fa-shirt',
            img: 'https://images.unsplash.com/photo-1581655353564-df123a1eb820?auto=format&fit=crop&q=80&w=600',
            desc: '100% Premium Honduran Cotton T-Shirt with official Mandujano Crest front & Tela 2027 back print.',
            hasSizes: true
        },
        {
            id: 'cap-embroidered',
            name: 'Commemorative Beach Cap / Visor',
            icon: 'fa-hat-cowboy',
            img: 'https://images.unsplash.com/photo-1588850561407-ed78c282e89b?auto=format&fit=crop&q=80&w=400',
            desc: 'Breathable UV-protection sun visor cap embroidered with Mandujano Family Reunion emblem.',
            hasSizes: false
        }
    ];

    const [itemStates, setItemStates] = useState({
        'tshirt-teal': { size: 'L', qty: 1 },
        'cap-embroidered': { qty: 1 }
    });
    
    const allSiblings = useMemo(() => [...familyData.sisters, ...familyData.brothers], [familyData]);

    const updateItemState = (id, field, value) => {
        setItemStates(prev => ({
            ...prev,
            [id]: { ...prev[id], [field]: value }
        }));
    };

    const addToCart = (product) => {
        const config = itemStates[product.id];
        const qty = parseInt(config.qty) || 1;
        const cartItem = {
            cartId: `${product.id}-${Date.now()}`,
            id: product.id,
            name: product.name,
            size: config.size || 'Standard',
            qty: qty
        };

        setCart(prev => [...prev, cartItem]);
        showToast(`Added ${qty}x ${product.name} to order request!`, 'success');
    };

    const removeFromCart = (cartId) => {
        setCart(prev => prev.filter(item => item.cartId !== cartId));
    };

    const totalItemCount = useMemo(() => cart.reduce((acc, curr) => acc + curr.qty, 0), [cart]);

    const submitOrder = async (e) => {
        e.preventDefault();
        if (cart.length === 0) {
            alert('Your selection list is empty! Please add items to your request first.');
            return;
        }

        const payload = {
            branch: selectedBranch,
            items: cart,
            totalItems: totalItemCount,
            createdAt: new Date().toISOString()
        };

        if (window.db) {
            try {
                await window.db.collection('merchOrders').add(payload);
                showToast('¡Solicitud de prendas guardada con éxito!', 'success');
            } catch (err) {
                console.error("Order save error:", err);
                showToast('Saved order request locally.', 'success');
            }
        }

        alert(`Apparel request submitted successfully for ${selectedBranch}! Total: ${totalItemCount} item(s). Your welcome package will be ready at check-in.`);
        setCart([]);
    };

    return (
        <div className="space-y-8">
            <div className="bg-gradient-to-r from-caribbean-dark via-tropical-900 to-slate-900 text-white rounded-3xl p-8 shadow-xl">
                <span className="px-3 py-1 bg-amber-400 text-slate-900 text-xs font-bold rounded-full uppercase tracking-wider">
                    {t.merchShopTag || "Official Reunion Apparel"}
                </span>
                <h2 className="text-2xl sm:text-4xl font-extrabold font-serif-title mt-2">
                    {t.merchTitle || "Family Reunion Souvenirs & Apparel"}
                </h2>
                <p className="text-tropical-200 text-sm mt-2 max-w-2xl">
                    {t.merchDesc || "Select your T-shirt sizes and commemorative caps for your family branch. All apparel is complimentary and included in the reunion package!"}
                </p>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
                {/* APPAREL CARDS (2 ITEMS) */}
                <div className="lg:col-span-8 space-y-6">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                        {merchItems.map(item => {
                            const state = itemStates[item.id];
                            return (
                                <div key={item.id} className="bg-white border border-slate-200 rounded-3xl overflow-hidden shadow-sm hover:shadow-md transition flex flex-col justify-between">
                                    <div>
                                        <div className="relative h-48 bg-slate-100 overflow-hidden">
                                            <img src={item.img} alt={item.name} className="w-full h-full object-cover hover:scale-105 transition-transform duration-300" />
                                            <span className="absolute top-3 right-3 bg-emerald-600/95 text-white font-bold text-xs px-3 py-1 rounded-full shadow border border-emerald-400">
                                                <i className="fa-solid fa-gift mr-1"></i> Included / Incluido
                                            </span>
                                        </div>
                                        <div className="p-5 space-y-3">
                                            <h3 className="font-bold text-slate-900 text-base">{item.name}</h3>
                                            <p className="text-xs text-slate-500 leading-relaxed">{item.desc}</p>

                                            <div className="space-y-2 pt-2 border-t border-slate-100">
                                                {item.hasSizes && (
                                                    <div>
                                                        <label className="block text-[10px] font-bold text-slate-700 uppercase mb-1">
                                                            {t.selectSizeLabel || "Select Size"}
                                                        </label>
                                                        <div className="flex gap-1.5 flex-wrap">
                                                            {['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL'].map(sz => (
                                                                <button
                                                                    key={sz}
                                                                    type="button"
                                                                    onClick={() => updateItemState(item.id, 'size', sz)}
                                                                    className={`px-2.5 py-1 text-xs font-bold rounded-lg border transition ${
                                                                        state.size === sz
                                                                            ? 'bg-tropical-600 text-white border-tropical-600 shadow'
                                                                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                                                                    }`}
                                                                >
                                                                    {sz}
                                                                </button>
                                                            ))}
                                                        </div>
                                                    </div>
                                                )}

                                                <div className="w-full">
                                                    <label className="block text-[10px] font-bold text-slate-700 uppercase mb-1">
                                                        {t.quantityLabel || "Quantity"}
                                                    </label>
                                                    <input 
                                                        type="number" 
                                                        min="1" 
                                                        max="20" 
                                                        value={state.qty}
                                                        onChange={(e) => updateItemState(item.id, 'qty', e.target.value)}
                                                        className="w-full text-xs p-2 rounded-xl border border-slate-300 outline-none font-bold"
                                                    />
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    <div className="p-5 pt-0">
                                        <button 
                                            type="button"
                                            onClick={() => addToCart(item)}
                                            className="w-full bg-tropical-600 hover:bg-tropical-700 text-white font-bold py-2.5 rounded-xl shadow transition text-xs flex items-center justify-center gap-2"
                                        >
                                            <i className="fa-solid fa-cart-plus"></i> {t.addToOrder || "Add to Selection"}
                                        </button>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>

                {/* SELECTION SUMMARY SIDEBAR */}
                <div className="lg:col-span-4 bg-white rounded-3xl p-6 shadow-md border border-slate-200 flex flex-col justify-between">
                    <div>
                        <h3 className="text-lg font-bold font-serif-title text-slate-900 border-b border-slate-100 pb-3 flex items-center gap-2">
                            <i className="fa-solid fa-box-open text-amber-500"></i>
                            {t.orderSummary || "Apparel Order Summary"}
                        </h3>

                        <div className="mt-4 mb-3">
                            <label className="block text-xs font-bold text-slate-700 uppercase mb-1">
                                {t.branchOrderingForLabel || "Branch Ordering For"}
                            </label>
                            <select 
                                value={selectedBranch}
                                onChange={(e) => setSelectedBranch(e.target.value)}
                                className="w-full text-xs p-2.5 rounded-xl border border-slate-300 bg-slate-50 font-medium outline-none"
                            >
                                {allSiblings.map(s => (
                                    <option key={s.id} value={`Branch #${s.order}: ${s.name}`}>
                                        Branch #{s.order}: {s.name}
                                    </option>
                                ))}
                            </select>
                        </div>

                        {cart.length === 0 ? (
                            <div className="text-center py-10 bg-slate-50 rounded-2xl border-2 border-dashed border-slate-200 my-4">
                                <i className="fa-solid fa-basket-shopping text-3xl text-slate-300 mb-2"></i>
                                <p className="text-xs text-slate-500 font-medium">
                                    {t.cartEmptyMsg || "No items selected yet. Choose sizes above and add to your branch request."}
                                </p>
                            </div>
                        ) : (
                            <div className="space-y-3 my-4 max-h-[300px] overflow-y-auto custom-scrollbar">
                                {cart.map(item => (
                                    <div key={item.cartId} className="bg-slate-50 border border-slate-200 rounded-2xl p-3 flex items-center justify-between gap-2">
                                        <div>
                                            <p className="text-xs font-bold text-slate-900 line-clamp-1">{item.name}</p>
                                            <p className="text-[10px] text-slate-500 font-medium">
                                                {item.qty}x {item.size !== 'Standard' ? `• Size: ${item.size}` : ''}
                                            </p>
                                        </div>
                                        <div className="flex items-center space-x-2 shrink-0">
                                            <span className="text-xs font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-200">
                                                Included
                                            </span>
                                            <button 
                                                onClick={() => removeFromCart(item.cartId)}
                                                className="text-slate-400 hover:text-rose-600 transition"
                                            >
                                                <i className="fa-solid fa-trash text-xs"></i>
                                            </button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}
                    </div>

                    <div className="border-t border-slate-100 pt-4 space-y-4">
                        <div className="flex justify-between items-center text-base font-extrabold">
                            <span className="text-slate-700">Total Items:</span>
                            <span className="text-xl font-serif-title text-tropical-700">{totalItemCount} Units</span>
                        </div>

                        <button 
                            onClick={submitOrder}
                            disabled={cart.length === 0}
                            className={`w-full font-bold py-3.5 rounded-xl shadow transition text-xs uppercase tracking-wider flex items-center justify-center gap-2 ${
                                cart.length > 0
                                    ? 'bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-slate-900'
                                    : 'bg-slate-200 text-slate-400 cursor-not-allowed'
                            }`}
                        >
                            <i className="fa-solid fa-check-circle"></i> {t.placeOrder || "Submit Apparel Request"}
                        </button>
                    </div>
                </div>
            </div>
        </div>
    );
}

// --- DATABASE BACKUP & RESTORE UTILITIES ---
const BackupManager = {
    // 1. Export All Firestore Collections to a Local JSON File
    async downloadBackup() {
        if (!window.db) {
            alert("Firestore is not connected.");
            return;
        }

        try {
            // A. Fetch Family Tree
            const treeDoc = await window.db.collection('reunion').doc('familyTree').get();
            const familyTree = treeDoc.exists ? treeDoc.data() : null;

            // B. Fetch RSVPs
            const rsvpSnap = await window.db.collection('rsvps').get();
            const rsvps = rsvpSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

            // C. Fetch Guestbook Messages
            const msgSnap = await window.db.collection('messages').get();
            const messages = msgSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

            // D. Fetch Memories
            const memSnap = await window.db.collection('memories').get();
            const memories = memSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

            // E. Fetch Apparel Orders
            const merchSnap = await window.db.collection('merchOrders').get();
            const merchOrders = merchSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

            const fullBackup = {
                metadata: {
                    project: "Familia Mandujano Reunion",
                    exportedAt: new Date().toISOString(),
                    version: "1.0"
                },
                familyTree,
                rsvps,
                messages,
                memories,
                merchOrders
            };

            // Trigger Browser File Download
            const jsonString = `data:text/json;charset=utf-8,${encodeURIComponent(JSON.stringify(fullBackup, null, 2))}`;
            const downloadAnchor = document.createElement('a');
            const dateStr = new Date().toISOString().split('T')[0];
            downloadAnchor.setAttribute("href", jsonString);
            downloadAnchor.setAttribute("download", `mandujano_reunion_backup_${dateStr}.json`);
            document.body.appendChild(downloadAnchor);
            downloadAnchor.click();
            downloadAnchor.remove();

        } catch (err) {
            console.error("Backup export failed:", err);
            alert("Error generating backup. Check console for details.");
        }
    },

    // 2. Restore Firestore Collections from a Chosen JSON File
    async restoreBackup(file, onComplete) {
        if (!window.db) return;

        const reader = new FileReader();
        reader.onload = async (e) => {
            try {
                const data = JSON.parse(e.target.result);

                if (!data.familyTree) {
                    alert("Invalid backup file: Missing family tree data.");
                    return;
                }

                const confirmed = confirm(
                    `Restore data from ${data.metadata?.exportedAt || 'selected file'}?\n\nWARNING: This will sync the tree, RSVPs, and memories to match this snapshot.`
                );
                if (!confirmed) return;

                // A. Restore Family Tree
                await window.db.collection('reunion').doc('familyTree').set(data.familyTree);

                // B. Restore Collections using Firestore Batches
                const restoreCollection = async (collName, items = []) => {
                    if (!items.length) return;
                    const batch = window.db.batch();
                    items.forEach(item => {
                        const { id, ...docData } = item;
                        const ref = window.db.collection(collName).doc(id || undefined);
                        batch.set(ref, docData);
                    });
                    await batch.commit();
                };

                await restoreCollection('rsvps', data.rsvps);
                await restoreCollection('messages', data.messages);
                await restoreCollection('memories', data.memories);
                await restoreCollection('merchOrders', data.merchOrders);

                alert("Database restored successfully! Refreshing...");
                window.location.reload();
            } catch (err) {
                console.error("Restore failed:", err);
                alert("Failed to parse or restore the JSON backup.");
            }
        };
        reader.readAsText(file);
    }
};

function AdminBackupModal({ isOpen, onClose }) {
    const fileInputRef = useRef(null);

    if (!isOpen) return null;

    return (
        <div className="fixed inset-0 z-[120] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-4">
            <div className="bg-slate-900 border border-slate-800 rounded-3xl max-w-md w-full p-6 text-white shadow-2xl">
                <div className="flex items-center justify-between border-b border-slate-800 pb-3 mb-4">
                    <h3 className="text-lg font-bold font-serif-title flex items-center gap-2">
                        <i className="fa-solid fa-database text-amber-400"></i> Database Snapshot & Restore
                    </h3>
                    <button onClick={onClose} className="text-slate-400 hover:text-white">
                        <i className="fa-solid fa-xmark"></i>
                    </button>
                </div>

                <div className="space-y-4">
                    {/* Export Action */}
                    <div className="bg-slate-800/80 p-4 rounded-2xl border border-slate-700">
                        <h4 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                            <i className="fa-solid fa-download text-emerald-400"></i> Download Snapshot
                        </h4>
                        <p className="text-xs text-slate-400 mt-1">
                            Saves all lineage, portrait links, RSVPs, memories, and apparel orders to a single `.json` file on your computer.
                        </p>
                        <button 
                            onClick={BackupManager.downloadBackup}
                            className="mt-3 w-full bg-emerald-600 hover:bg-emerald-500 text-white font-bold py-2.5 rounded-xl text-xs shadow transition flex items-center justify-center gap-2"
                        >
                            <i className="fa-solid fa-cloud-arrow-down"></i> Export Full Backup (.json)
                        </button>
                    </div>

                    {/* Restore Action */}
                    <div className="bg-slate-800/80 p-4 rounded-2xl border border-slate-700">
                        <h4 className="text-sm font-bold text-slate-100 flex items-center gap-2">
                            <i className="fa-solid fa-upload text-amber-400"></i> Restore from File
                        </h4>
                        <p className="text-xs text-slate-400 mt-1">
                            Upload a previously saved `.json` file to restore your entire platform to that point in time.
                        </p>
                        <input 
                            type="file" 
                            accept=".json"
                            ref={fileInputRef}
                            onChange={(e) => {
                                if (e.target.files[0]) {
                                    BackupManager.restoreBackup(e.target.files[0]);
                                }
                            }}
                            className="hidden" 
                        />
                        <button 
                            onClick={() => fileInputRef.current && fileInputRef.current.click()}
                            className="mt-3 w-full bg-amber-500 hover:bg-amber-400 text-slate-900 font-bold py-2.5 rounded-xl text-xs shadow transition flex items-center justify-center gap-2"
                        >
                            <i className="fa-solid fa-file-import"></i> Choose Backup File & Restore
                        </button>
                    </div>
                </div>

                <div className="mt-6 text-right">
                    <button 
                        onClick={onClose}
                        className="px-4 py-2 rounded-xl text-xs font-semibold text-slate-400 hover:text-white"
                    >
                        Close
                    </button>
                </div>
            </div>
        </div>
    );
}

// Render application
const ReactDOMObj = window.ReactDOM || ReactDOM;
const root = ReactDOMObj.createRoot(document.getElementById('root'));
root.render(React.createElement(App));
