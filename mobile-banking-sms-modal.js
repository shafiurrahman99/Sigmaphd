(function (global) {
    const MODAL_ID = 'sigmaphd-mfs-sms-modal';
    const STYLE_ID = 'sigmaphd-mfs-sms-style';

    function ensureStyles() {
        if (document.getElementById(STYLE_ID)) return;
        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            #${MODAL_ID} {
                position: fixed; inset: 0; z-index: 99999;
                display: none; align-items: center; justify-content: center;
                background: rgba(15, 23, 42, 0.65); padding: 16px; font-family: system-ui, sans-serif;
            }
            #${MODAL_ID}.open { display: flex; }
            #${MODAL_ID} .mfs-box {
                width: 100%; max-width: 440px; background: #fff; border-radius: 14px;
                box-shadow: 0 20px 50px rgba(0,0,0,0.28); overflow: hidden; color: #0f172a;
            }
            #${MODAL_ID} .mfs-head {
                display: flex; align-items: center; justify-content: space-between;
                padding: 14px 18px; background: #0f172a; color: #fff; font-weight: 600;
            }
            #${MODAL_ID} .mfs-close {
                background: transparent; border: none; color: #fff; font-size: 20px; cursor: pointer;
            }
            #${MODAL_ID} .mfs-body { padding: 18px; display: flex; flex-direction: column; gap: 12px; }
            #${MODAL_ID} .mfs-net {
                background: #ecfdf5; border: 1px solid #10b981; border-radius: 10px;
                padding: 12px 14px; display: flex; justify-content: space-between; align-items: center;
            }
            #${MODAL_ID} .mfs-net-label { font-size: 13px; color: #065f46; font-weight: 600; }
            #${MODAL_ID} .mfs-net-val { font-size: 20px; font-weight: 700; color: #047857; }
            #${MODAL_ID} label { font-size: 12px; font-weight: 600; color: #334155; display: block; margin-bottom: 4px; }
            #${MODAL_ID} input, #${MODAL_ID} select, #${MODAL_ID} textarea {
                width: 100%; box-sizing: border-box; padding: 9px 11px; border: 1px solid #cbd5e1;
                border-radius: 8px; font-size: 14px;
            }
            #${MODAL_ID} .mfs-submit {
                width: 100%; padding: 11px; border: none; border-radius: 9px;
                background: #059669; color: #fff; font-weight: 600; font-size: 15px; cursor: pointer;
            }
            #${MODAL_ID} .mfs-err { color: #b91c1c; font-size: 12px; min-height: 16px; }
        `;
        document.head.appendChild(style);
    }

    let activeConfig = null;

    function ensureModal() {
        ensureStyles();
        let el = document.getElementById(MODAL_ID);
        if (el) return el;

        el = document.createElement('div');
        el.id = MODAL_ID;
        el.innerHTML = `
            <div class="mfs-box" role="dialog" aria-modal="true">
                <div class="mfs-head">
                    <span>Payment by Mobile Banking</span>
                    <button type="button" class="mfs-close" aria-label="Close">&times;</button>
                </div>
                <form class="mfs-body" id="sigmaphd-mfs-form">
                    <div class="mfs-net">
                        <span class="mfs-net-label">Net Payable</span>
                        <span class="mfs-net-val" id="sigmaphd-mfs-net">৳0.00</span>
                    </div>
                    <div>
                        <label for="sigmaphd-mfs-provider">Mobile Banking Channel</label>
                        <select id="sigmaphd-mfs-provider" required>
                            <option value="bKash">bKash</option>
                            <option value="Nagad">Nagad</option>
                            <option value="Rocket">Rocket</option>
                            <option value="Upay">Upay</option>
                        </select>
                    </div>
                    <div>
                        <label for="sigmaphd-mfs-sender">Sender Mobile Number</label>
                        <input id="sigmaphd-mfs-sender" type="tel" placeholder="01XXXXXXXXX" required />
                    </div>
                    <div>
                        <label for="sigmaphd-mfs-trx">Transaction ID (TrxID)</label>
                        <input id="sigmaphd-mfs-trx" type="text" placeholder="e.g. 9ABC12XY" required />
                    </div>
                    <div>
                        <label for="sigmaphd-mfs-sms">SMS Text (Optional)</label>
                        <textarea id="sigmaphd-mfs-sms" rows="2" placeholder="Paste mobile banking SMS"></textarea>
                    </div>
                    <div class="mfs-err" id="sigmaphd-mfs-err"></div>
                    <button type="submit" class="mfs-submit">Submit Mobile Banking SMS</button>
                </form>
            </div>
        `;
        document.body.appendChild(el);

        const close = () => {
            el.classList.remove('open');
            activeConfig = null;
        };

        el.querySelector('.mfs-close').addEventListener('click', close);
        el.addEventListener('click', (e) => {
            if (e.target === el) close();
        });

        el.querySelector('#sigmaphd-mfs-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            if (!activeConfig) return;

            const errEl = document.getElementById('sigmaphd-mfs-err');
            const submitBtn = el.querySelector('.mfs-submit');
            errEl.textContent = '';

            const mfsChannel = document.getElementById('sigmaphd-mfs-provider').value;
            const senderMobile = document.getElementById('sigmaphd-mfs-sender').value.trim();
            const trxId = document.getElementById('sigmaphd-mfs-trx').value.trim().toUpperCase();
            const smsText = document.getElementById('sigmaphd-mfs-sms').value.trim();

            if (!senderMobile || !trxId) {
                errEl.textContent = 'Sender mobile এবং TrxID দিন।';
                return;
            }

            const payload = {
                context_type: activeConfig.contextType,
                net_payable: activeConfig.netPayable,
                payment_method: 'Payment by Mobile Banking',
                mfs_channel: mfsChannel,
                sender_mobile: senderMobile,
                trx_id: trxId,
                sms_text: smsText,
                meta: activeConfig.meta || {}
            };

            submitBtn.disabled = true;
            try {
                if (typeof activeConfig.onSubmit === 'function') {
                    await activeConfig.onSubmit(payload);
                }
                close();
            } catch (err) {
                errEl.textContent = err?.message || 'সাবমিট করা যায়নি।';
            } finally {
                submitBtn.disabled = false;
            }
        });

        return el;
    }

    global.SigmaMobileBankingModal = {
        open({ contextType, netPayable, meta = {}, onSubmit }) {
            const modal = ensureModal();
            const amount = Number(netPayable || 0);
            activeConfig = { contextType, netPayable: amount, meta, onSubmit };

            document.getElementById('sigmaphd-mfs-net').textContent = `৳${amount.toFixed(2)}`;
            document.getElementById('sigmaphd-mfs-trx').value = '';
            document.getElementById('sigmaphd-mfs-sms').value = '';
            document.getElementById('sigmaphd-mfs-err').textContent = '';

            modal.classList.add('open');
        }
    };
})(window);